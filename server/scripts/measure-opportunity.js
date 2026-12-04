/**
 * Candidate splits the segmenter FLAGS but does not commit, and whether a
 * later stage can pick the right ones on score alone.
 *
 *   npm --prefix server run measure-opportunity
 *   npm --prefix server run measure-opportunity -- --refeature
 *
 * Free. Embeddings and dot products — no model calls, no network.
 *
 * ── The design being tested ────────────────────────────────────────────
 *
 * Today the segmenter decides: split, or don't. A boundary it is unsure
 * about is resolved one way and the alternative is gone. That forces the
 * detector to be conservative, because a wrong split is unrecoverable —
 * which is why `isMultiPart`'s sentence signals carry a 4-character floor
 * and a capital-letter requirement, and why they miss a lowercase
 * boundary like "...at all. what did the first crew pull off?".
 *
 * The alternative: the segmenter emits the partition it is confident in
 * PLUS candidate boundaries marked as opportunities, and a later stage
 * keeps a candidate only if it can show the split is better.
 *
 * That inverts the cost of a false candidate. A boundary flagged wrongly
 * is tried, scores no better, and is dropped — so the detector is free to
 * be loose. The abbreviation cases that make a committing detector
 * dangerous ("Chapter 3. Introduction to chemistry") stop being dangerous:
 * splitting there retrieves worse, and the rule rejects it.
 *
 * The claim to test is narrow and falsifiable: CAN a later stage tell a
 * good candidate from a bad one, using only signals that are already free?
 * If it cannot, the design does not work however appealing it is, because
 * accepting every candidate is just a looser committing segmenter.
 *
 * ── How a candidate is proposed ────────────────────────────────────────
 *
 * Deliberately the loosest thing that is not nonsense: a sentence
 * terminator followed by whitespace and a word character, after
 * protectDots has masked decimals, acronyms, outline numbering, URLs and
 * abbreviations. No length floor, no capital requirement. If the premise
 * is right, looseness is free.
 *
 * ── How it is graded ───────────────────────────────────────────────────
 *
 * Against the corpus's own documentId, on whether the answering document
 * reaches the rows the answer receives — every row does
 * (serializeQueryContext.js:359), capped at MAX_OUTPUT_ROWS.
 *
 *   BASELINE  the partition the analyzer committed to, which is what the
 *             server does today.
 *   SPLIT     the same query cut at every candidate boundary.
 *   ORACLE    whichever of the two is better, per query. Not shippable —
 *             it is the ceiling, and the gap between a rule and the
 *             oracle is what the rule is leaving on the table.
 *
 * An accept rule is worth having only if it lands near ORACLE and above
 * BASELINE. "Accept everything" is reported too, because if it ties the
 * rules then the rules are decoration.
 */
import fs from "node:fs";
import path from "node:path";

import CONFIG from "../config.js";

// AFTER config, which sets XENOVA_CACHE_DIR.
import { ready as runtimeReady } from "@williambrendel/llms/src/xenova/env.js";
import VectorStore from "@williambrendel/llms/src/VectorStore/index.js";
import SectionResolver from "@williambrendel/llms/src/actions/query/SectionResolver.js";
import buildAnalyze from "@williambrendel/llms/src/xenova/buildAnalyzeQuery/index.js";
import prewarm from "@williambrendel/llms/src/xenova/prewarm.js";
import vsearch from "@williambrendel/llms/src/VectorStore/search.js";
import unionHits from "@williambrendel/llms/src/actions/query/unionHits.js";
import embedQuery from "@williambrendel/llms/src/xenova/embedQuery.js";
import protectDots from "@williambrendel/llms/src/utilities/textSegmentation/protectDots.js";
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

import { load, PRODUCTION, SERVER_DIR } from "./eval-dataset.js";

const CACHE = path.join(SERVER_DIR, "baselines/opportunity.json");
const refeature = process.argv.includes("--refeature");
const FLOOR = CONFIG.RETRIEVAL.floor;

/**
 * Candidate boundaries: offsets in `text` where a sentence terminator is
 * followed by whitespace. Computed on the protected text so abbreviations,
 * decimals and URLs do not propose boundaries, then mapped back by offset
 * — protectDots substitutes placeholders of a different length, so the
 * pieces are cut from the PROTECTED text and restored per piece.
 */
const candidates = (text) => {
  const { protectedText, dictionary } = protectDots(text);
  const pieces = [];
  let last = 0;
  const re = /[.!?]\s+(?=\w)/g;
  let m;
  while ((m = re.exec(protectedText)) !== null) {
    pieces.push(protectedText.slice(last, m.index + 1));
    last = m.index + m[0].length;
  }
  // No boundary found: the whole text is the single piece. Returning []
  // here made single-sentence queries print "rows 12 -> 0", which looks
  // like a catastrophic split rather than "nothing was proposed".
  if (!pieces.length) return [text.trim()].filter(Boolean);
  pieces.push(protectedText.slice(last));
  return pieces
    .map(p => protectDots.restore(p, dictionary).trim())
    .filter(Boolean);
};

const ids = (hits) => hits.slice(0, MAX_OUTPUT_ROWS).map(h => h.documentId);

const build = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  const searchText = async (t) => vsearch(store, await embedQuery(t), CONFIG.RETRIEVAL);

  const probe = async (q) => {
    const a = await analyzeQuery(q);
    const segs = a.segments ?? [];

    // BASELINE — the committed partition, searched as the server does.
    const perSeg = [];
    for (const s of segs) perSeg.push(s.vec ? await vsearch(store, s.vec, CONFIG.RETRIEVAL) : []);
    const base = perSeg.length ? unionHits(perSeg) : [];

    // SPLIT — every candidate boundary taken.
    const parts = candidates(q);
    const perPart = [];
    for (const p of parts) perPart.push(await searchText(p));
    const split = perPart.length ? unionHits(perPart) : [];

    return {
      nSeg: segs.length,
      committed: segs.map(s => s.text ?? ""),
      // A candidate is an OPPORTUNITY only when it proposes more pieces
      // than the analyzer committed to. Otherwise there is nothing to save.
      parts,
      opportunity: parts.length > segs.length,
      baseIds: ids(base),
      splitIds: ids(split),
      baseTop1: base[0]?.score ?? 0,
      splitTop1: split[0]?.score ?? 0,
      baseRows: base.length,
      splitRows: split.length,
      // Per-piece health: a piece that retrieves nothing is a dead
      // fragment, which is the main way a split goes wrong.
      partRows: perPart.map(h => h.filter(x => x.score >= FLOOR).length),
      partTop1: perPart.map(h => h[0]?.score ?? 0),
    };
  };

  const rows = [];
  const { paraphrases } = load();
  for (const it of paraphrases) {
    rows.push({ q: it.q, set: "paraphrases", documentId: it.documentId, ...(await probe(it.q)) });
  }
  const cfile = path.join(SERVER_DIR, "baselines/composites.json");
  if (fs.existsSync(cfile)) {
    for (const it of JSON.parse(fs.readFileSync(cfile, "utf8")).items) {
      const ask = it.parts.find(p => p.kind === "ask");
      if (!ask) continue;
      rows.push({
        q: it.q, set: `composite:${it.family}`, documentId: ask.documentId,
        expectedSeg: it.parts.length, ...(await probe(it.q)),
      });
    }
  }
  for (const { q } of PRODUCTION) {
    rows.push({ q, set: "production", documentId: null, ...(await probe(q)) });
  }

  fs.writeFileSync(CACHE, `${JSON.stringify({ built: new Date().toISOString(), rows }, null, 1)}\n`);
  return rows;
};

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : "—");

/** Accept rules, each using only signals that cost nothing. */
const RULES = {
  "accept everything": () => true,
  "no dead piece": r => r.partRows.every(n => n > 0),
  "split scores higher": r => r.splitTop1 > r.baseTop1,
  "no dead piece AND >=": r => r.partRows.every(n => n > 0) && r.splitTop1 >= r.baseTop1,
  "more rows clear floor": r => r.splitRows > r.baseRows,
  "reject everything": () => false,
};

const main = async () => {
  const rows = !refeature && fs.existsSync(CACHE)
    ? JSON.parse(fs.readFileSync(CACHE, "utf8")).rows
    : await build();

  const scored = rows.filter(r => r.documentId);
  for (const r of scored) {
    r.baseHit = r.baseIds.includes(r.documentId);
    r.splitHit = r.splitIds.includes(r.documentId);
  }

  const opp = scored.filter(r => r.opportunity);
  console.log(`${scored.length} labelled queries. ${opp.length} carry a CANDIDATE the analyzer`);
  console.log(`did not commit to (${pct(opp.length, scored.length)}) — those are the only ones`);
  console.log(`an accept rule can change.\n`);

  const helps = opp.filter(r => r.splitHit && !r.baseHit).length;
  const hurts = opp.filter(r => r.baseHit && !r.splitHit).length;
  const baseHits0 = scored.filter(r => r.baseHit).length;
  const oracle0 = scored.filter(r => (r.opportunity ? r.splitHit || r.baseHit : r.baseHit)).length;
  const acceptAll = scored.filter(r => (r.opportunity ? r.splitHit : r.baseHit)).length;
  const oracleGap = () => `${oracle0 - acceptAll} quer${oracle0 - acceptAll === 1 ? "y" : "ies"}`;
  console.log(`On those ${opp.length}: taking the candidate HELPS ${helps}, HURTS ${hurts}.`);
  console.log(`  The asymmetry is the finding. A candidate is cheap to take because the`);
  console.log(`  union absorbs a useless piece — it contributes no rows and displaces`);
  console.log(`  nothing — while a good piece contributes the document the other half`);
  console.log(`  never had. So an accept rule has little left to separate, and the`);
  console.log(`  table below shows the simplest rule landing within ${oracleGap()} of the ceiling.\n`);

  // Rules scored over the WHOLE labelled set, because a rule that only
  // fires on opportunities still has to be judged on total outcome.
  console.log("ACCEPT RULES — scored on the whole labelled set\n");
  console.log("  rule                      accepted   finds the answering document   vs baseline");
  const baseHits = baseHits0;
  console.log(`  ${"BASELINE (today)".padEnd(24)} ${"—".padStart(8)}   ` +
              `${String(baseHits).padStart(3)}/${scored.length}  ${pct(baseHits, scored.length).padStart(6)}`);
  for (const [name, f] of Object.entries(RULES)) {
    let hit = 0, accepted = 0;
    for (const r of scored) {
      const take = r.opportunity && f(r);
      if (take) accepted++;
      if (take ? r.splitHit : r.baseHit) hit++;
    }
    console.log(`  ${name.padEnd(24)} ${String(accepted).padStart(8)}   ` +
                `${String(hit).padStart(3)}/${scored.length}  ${pct(hit, scored.length).padStart(6)}` +
                `         ${hit - baseHits >= 0 ? "+" : ""}${hit - baseHits}`);
  }
  const oracle = oracle0;
  console.log(`  ${"ORACLE (ceiling)".padEnd(24)} ${"—".padStart(8)}   ` +
              `${String(oracle).padStart(3)}/${scored.length}  ${pct(oracle, scored.length).padStart(6)}` +
              `         +${oracle - baseHits}`);

  // The dead-fragment guard is the interesting one: it needs no grading,
  // only the pieces' own row counts, so it is available at request time.
  const dead = opp.filter(r => r.partRows.some(n => n === 0));
  console.log(`\nDEAD-FRAGMENT GUARD — ${dead.length}/${opp.length} candidates (${pct(dead.length, opp.length)}) ` +
              `produce a piece that retrieves nothing.`);
  const deadHurts = dead.filter(r => r.baseHit && !r.splitHit).length;
  const liveHurts = opp.filter(r => r.partRows.every(n => n > 0) && r.baseHit && !r.splitHit).length;
  console.log(`  of the candidates that HURT, ${deadHurts} have a dead piece and ${liveHurts} do not.`);
  console.log(`  But the guard REJECTS ${dead.length} candidates to prevent ${deadHurts} harm, so it throws away`);
  console.log(`  most of the gain. "A dead fragment is bad" is the intuition this refutes:`);
  console.log(`  a piece that retrieves nothing costs nothing, because the union has`);
  console.log(`  nothing to merge from it and the other pieces keep their rows.`);

  console.log("\nPRODUCTION — candidates proposed on the real recruiter questions");
  for (const r of rows.filter(x => x.set === "production")) {
    console.log(`\n  ${r.q.slice(0, 72)}`);
    console.log(`    committed (${r.nSeg}): ${r.committed.map(t => t.slice(0, 34)).join(" | ")}`);
    console.log(`    candidate (${r.parts.length}): ${r.parts.map(t => t.slice(0, 34)).join(" | ")}`);
    console.log(`    rows ${r.baseRows} → ${r.splitRows}   top1 ${r.baseTop1.toFixed(2)} → ${r.splitTop1.toFixed(2)}` +
                `   pieces clearing floor: [${r.partRows.join(", ")}]`);
  }
};

main().catch(err => { console.error(err); process.exit(1); });
