/**
 * The cascade measured PER SEGMENT, which is the granularity it runs at.
 *
 *   npm --prefix server run measure-segments
 *   npm --prefix server run measure-segments -- --refeature
 *
 * Free. No model calls, no network.
 *
 * ── Why per segment ─────────────────────────────────────────────────────
 *
 * Every earlier measurement in this directory scored a whole query, which
 * cannot see the thing the design turns on: a query is split first, and
 * each piece then succeeds or fails on its own. A two-part question with
 * one strong half and one dead half looks "fine" per query — the union has
 * good rows in it — while the dead half is silently unanswered. Scoring
 * segments is what makes that visible.
 *
 * ── What already exists, and in what order ──────────────────────────────
 *
 * Three of the five stages are in the library today, in actions/query:
 *
 *   partition    `analysis.segments` — the analyzer splits the query.
 *   score        `retrieve()` maps the searchable segments through
 *                `Promise.all`, so the per-segment searches already run
 *                concurrently, and returns `perSegmentHits` alongside the
 *                union. index.js:225.
 *   discard      `shouldSearchSegment` drops a segment the classifier calls
 *                CONVERSATIONAL with confidence above
 *                SEGMENT_SKIP_CONFIDENCE_THRESHOLD. index.js:126.
 *
 * But `discard` runs BEFORE `score`, not after it. A segment labelled
 * CONVERSATIONAL is never searched, so nobody ever learns what it would
 * have scored. That is the one ordering difference from the design, and it
 * is a real one rather than a stylistic one: the question "is this segment
 * worthless?" is being answered by the classifier alone when a free,
 * sharper answer — "it scores 0.94 against the corpus, so evidently not" —
 * was available and discarded unread.
 *
 * So this script searches the skipped segments too, which the server never
 * does, and reports what they would have scored. That is the measurement
 * that decides the ordering.
 *
 * Two stages do not exist:
 *
 *   understand   a segment that is on-topic and valuable but unmatched
 *                because it names something outside the corpus — a product,
 *                a company, a URL — or because it asks for an action rather
 *                than a fact. Today only one narrow case is handled, and
 *                only behind the HIRING regex: `detect()` in
 *                server/company-context.js.
 *   first pass   Haiku, for whatever is still unresolved.
 *
 * This script sizes them: how many segments reach each, and what they look
 * like. A stage nobody reaches does not need building.
 *
 * ── Segments route; the query is what gets decided ──────────────────────
 *
 * The cascade walks segments, but the decision it produces is per query:
 * if ANY segment is still obscure at the end, the whole query goes to
 * Haiku, together with what the pre-analysis worked out about each piece.
 * Haiku is never handed a fragment.
 *
 * So the stages roll up with OR, and the binary metrics are scored against
 * the per-query label — the same label every other script here uses, so
 * the numbers are comparable to them:
 *
 *   POSITIVE  the corpus answers this query and retrieval as typed does
 *             not put the answering document in the rows the answer gets.
 *   NEGATIVE  it does.
 *
 * The segment table says WHICH stage earned each decision. The rollup
 * table says whether the cascade as a whole beats the rules it replaces.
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
import search from "@williambrendel/llms/src/VectorStore/search.js";
import { retrieve, shouldSearchSegment } from "@williambrendel/llms/src/actions/query/index.js";
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

import { detect, HIRING } from "../server/company-context.js";
import { load, PRODUCTION, OFF_DOMAIN, SERVER_DIR } from "./eval-dataset.js";

const CACHE = path.join(SERVER_DIR, "baselines/segment-signals.json");
const refeature = process.argv.includes("--refeature");

/** Stage 2's bar: this segment found its answer, stop here. */
const RESOLVED = 0.85;

/**
 * Stage 4 probes — cheap, deterministic shapes that say WHY a valuable
 * segment went unmatched. Each is a hypothesis about a different repair,
 * which is the point of naming them separately rather than lumping them
 * into one "needs Haiku" bucket.
 */
const PROBES = {
  // A URL: the subject is a web page, so the repair is a fetch.
  url: s => /https?:\/\/|\bwww\.\w|\w+\.(com|io|ai|co|health|org|net)\b/i.test(s),
  // An imperative asking for a ranked list or a search, not a fact:
  // "find me the top 3 …". The repair is a plan, not a better embedding.
  action: s => /\b(find|list|give|show|rank|compare|search|look\s+up|pull)\b.{0,24}\b(top|best|three|3|few|several|all|every)\b/i
    .test(s) || /\b(top|best)\s+\d+\b/i.test(s),
  // A capitalised token that is not sentence-initial and is not a word the
  // corpus knows: a proper noun — product, company, person. The repair is
  // to resolve the name before retrieving on it.
  propernoun: (s, known) => {
    const m = s.match(/(?!^)\b[A-Z][a-z]{2,}\b/g) || [];
    return m.some(w => !known.has(w.toLowerCase()));
  },
  // Hiring process vocabulary with no corpus counterpart: "candidacy",
  // "move forward". The repair is the expansion that already exists.
  process: s => HIRING.test(s),
};

const build = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store, resolver] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  // The corpus's own vocabulary, for the propernoun probe. A name the
  // corpus uses is not an unknown name.
  const known = new Set();
  for (const doc of store.documents ?? []) {
    for (const w of String(doc.text ?? "").match(/\b[A-Za-z][\w'-]+\b/g) ?? []) {
      known.add(w.toLowerCase());
    }
  }

  const probe = async (q, documentId) => {
    const analysis = await analyzeQuery(q);
    const { results, perSegmentHits, searched, skipped } = await retrieve({
      analysis, store, resolver,
      searchOptions: CONFIG.RETRIEVAL, maxOutputRows: MAX_OUTPUT_ROWS,
    });

    // perSegmentHits is aligned with `searched`, not with analysis.segments.
    const hitsByIndex = new Map();
    searched.forEach((segIndex, i) => hitsByIndex.set(segIndex, perSegmentHits[i]));

    const segs = [];
    for (let i = 0; i < analysis.segments.length; i++) {
      const seg = analysis.segments[i];
      const wasSearched = hitsByIndex.has(i);

      // The server never does this for a skipped segment. Do it here, so
      // the ordering question has an answer: what WOULD it have scored?
      const hits = wasSearched
        ? hitsByIndex.get(i)
        : (seg.vec ? await search(store, seg.vec, CONFIG.RETRIEVAL) : []);

      const text = seg.text ?? "";
      segs.push({
        text,
        label: seg.classification?.label ?? null,
        confidence: seg.classification?.confidence ?? null,
        conversational: seg.classification?.scores?.CONVERSATIONAL ?? null,
        searched: wasSearched,
        // shouldSearchSegment is the live discard rule, recorded so the
        // report quotes the real predicate and not a restatement of it.
        wouldDiscard: !shouldSearchSegment(seg),
        rows: hits.length,
        top1: hits[0]?.score ?? 0,
        hasTarget: documentId ? hits.some(h => h.documentId === documentId) : null,
        probes: Object.fromEntries(
          Object.entries(PROBES).map(([k, f]) => [k, !!f(text, known)])),
        companyDetected: !!detect(text),
      });
    }

    return {
      segments: segs,
      unionRows: results.length,
      unionHasTarget: documentId ? results.some(r => r.documentId === documentId) : null,
    };
  };

  const { paraphrases } = load();
  const rows = [];
  for (const it of paraphrases) {
    rows.push({ q: it.q, set: "paraphrases", documentId: it.documentId, ...(await probe(it.q, it.documentId)) });
  }
  for (const q of OFF_DOMAIN) {
    rows.push({ q, set: "off-domain", documentId: null, ...(await probe(q, null)) });
  }
  for (const { q } of PRODUCTION) {
    rows.push({ q, set: "production", documentId: null, ...(await probe(q, null)) });
  }

  fs.writeFileSync(CACHE, `${JSON.stringify({ built: new Date().toISOString(), rows }, null, 1)}\n`);
  return rows;
};

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : "—");

const main = async () => {
  const rows = !refeature && fs.existsSync(CACHE)
    ? JSON.parse(fs.readFileSync(CACHE, "utf8")).rows
    : await build();

  const segs = rows.flatMap(r => r.segments.map(s => ({ ...s, set: r.set, q: r.q })));
  console.log(`${rows.length} queries → ${segs.length} segments ` +
              `(${(segs.length / rows.length).toFixed(2)} per query)\n`);

  // ── Stage 1: does partitioning happen at all? ─────────────────────────
  const byCount = new Map();
  for (const r of rows) byCount.set(r.segments.length, (byCount.get(r.segments.length) || 0) + 1);
  console.log("STAGE 1 partition — segments per query");
  for (const n of [...byCount.keys()].sort((a, b) => a - b)) {
    console.log(`  ${n} segment${n === 1 ? " " : "s"}  ${String(byCount.get(n)).padStart(4)} ` +
                `queries  ${pct(byCount.get(n), rows.length)}`);
  }

  // ── Stage 2: resolved on score alone ─────────────────────────────────
  const resolved = segs.filter(s => s.top1 >= RESOLVED);
  console.log(`\nSTAGE 2 score — ${resolved.length}/${segs.length} segments ` +
              `(${pct(resolved.length, segs.length)}) score >= ${RESOLVED} and stop here`);
  const unresolved = segs.filter(s => s.top1 < RESOLVED);
  console.log(`  ${unresolved.length} fall through.`);

  // ── Stage 3: the ordering question ───────────────────────────────────
  //
  // The live rule discards before scoring. Of the segments it discards,
  // how many would have scored well enough to resolve at stage 2?
  const discarded = segs.filter(s => s.wouldDiscard);
  const discardedButGood = discarded.filter(s => s.top1 >= RESOLVED);
  console.log(`\nSTAGE 3 discard — the live rule (shouldSearchSegment) drops ` +
              `${discarded.length}/${segs.length} segments (${pct(discarded.length, segs.length)})`);
  console.log(`  of those, ${discardedButGood.length} would have scored >= ${RESOLVED} ` +
              `had anyone looked (${pct(discardedButGood.length, discarded.length || 1)}).`);
  if (discardedButGood.length) {
    console.log("  score-before-discard would rescue these:");
    for (const s of discardedButGood.slice(0, 8)) {
      console.log(`    ${s.top1.toFixed(2)}  ${String(s.label).padEnd(14)} ${s.text.slice(0, 52)}`);
    }
    if (discardedButGood.length > 8) console.log(`    … and ${discardedButGood.length - 8} more`);
  }
  const discardedAndBad = discarded.length - discardedButGood.length;
  console.log(`  the other ${discardedAndBad} score below the bar too, so on those the two ` +
              `orderings agree.`);

  // Still live after stage 2 and stage 3.
  const live = unresolved.filter(s => !s.wouldDiscard);
  console.log(`\n  ${live.length} segments survive both: valuable, and unmatched.`);

  // ── Stage 4: sizing the understand stage ─────────────────────────────
  console.log(`\nSTAGE 4 understand — why those ${live.length} went unmatched`);
  const names = Object.keys(PROBES);
  for (const k of names) {
    const hit = live.filter(s => s.probes[k]);
    console.log(`  ${k.padEnd(12)} ${String(hit.length).padStart(4)}  ${pct(hit.length, live.length).padStart(6)}`);
  }
  const anyProbe = live.filter(s => names.some(k => s.probes[k]));
  console.log(`  ${"any probe".padEnd(12)} ${String(anyProbe.length).padStart(4)}  ` +
              `${pct(anyProbe.length, live.length).padStart(6)}`);
  console.log(`  companyDetected ${live.filter(s => s.companyDetected).length} ` +
              `— what detect() already catches today`);

  // ── Stage 5: what is left for a model ────────────────────────────────
  const forHaiku = live.filter(s => !names.some(k => s.probes[k]));
  console.log(`\nSTAGE 5 first pass — ${forHaiku.length}/${segs.length} segments ` +
              `(${pct(forHaiku.length, segs.length)}) reach a model with nothing cheaper left to try`);
  for (const s of forHaiku.slice(0, 10)) {
    console.log(`  ${s.top1.toFixed(2)} ${String(s.label).padEnd(14)} ${s.text.slice(0, 54)}`);
  }
  if (forHaiku.length > 10) console.log(`  … and ${forHaiku.length - 10} more`);

  // ── The check that matters: off-domain must not reach a model ────────
  console.log("\nOFF-DOMAIN — none of these should reach stage 5");
  for (const r of rows.filter(x => x.set === "off-domain")) {
    for (const s of r.segments) {
      const stage = s.top1 >= RESOLVED ? "2 resolved"
        : s.wouldDiscard ? "3 discarded"
        : names.some(k => s.probes[k]) ? "4 understand" : "5 MODEL";
      console.log(`  ${stage.padEnd(13)} top1 ${s.top1.toFixed(2)} ${String(s.label).padEnd(14)} ${s.text.slice(0, 40)}`);
    }
  }

  // ── The rollup: segments route, the query is decided ────────────────
  //
  // Any segment left obscure sends the whole query to Haiku. So the
  // query-level prediction is an OR over its segments, and it is scored
  // against the per-query label used by every other script here.
  const stageOf = (s) => (s.top1 >= RESOLVED ? 2 : s.wouldDiscard ? 3
    : names.some(k => s.probes[k]) ? 4 : 5);

  const scored = rows.filter(r => r.documentId);   // only these carry a label
  const rules = {
    "cascade (any seg at 5)": r => r.segments.some(s => stageOf(s) === 5),
    "cascade (any seg at 4+)": r => r.segments.some(s => stageOf(s) >= 4),
    "union empty": r => r.unionRows === 0,
    "always": () => true,
    "never": () => false,
  };

  // Measured in measure-rewrite.js: a rewrite recovers a missed query some
  // of the time and breaks a working one some of the time. Those two rates
  // are being re-measured after the budget fix in that file, so no net
  // column is printed here rather than printing one from stale constants.
  console.log("\nROLLUP — per-query decision, scored on the per-query label");
  console.log(`  ${scored.length} labelled queries — ` +
              `${scored.filter(r => !r.unionHasTarget).length} POSITIVE, ` +
              `${scored.filter(r => r.unionHasTarget).length} NEGATIVE\n`);
  console.log("  rule                       TP   FP   TN   FN   prec    rec     FPR     FNR     acc");
  for (const [name, f] of Object.entries(rules)) {
    let TP = 0, FP = 0, TN = 0, FN = 0;
    for (const r of scored) {
      const yes = f(r), want = !r.unionHasTarget;
      if (yes && want) TP++; else if (yes && !want) FP++;
      else if (!yes && !want) TN++; else FN++;
    }
    const prec = TP + FP ? TP / (TP + FP) : 0;
    const rec = TP + FN ? TP / (TP + FN) : 0;
    const fpr = FP + TN ? FP / (FP + TN) : 0;
    const fnr = TP + FN ? FN / (TP + FN) : 0;
    console.log(`  ${name.padEnd(24)} ${String(TP).padStart(4)} ${String(FP).padStart(4)} ` +
                `${String(TN).padStart(4)} ${String(FN).padStart(4)}   ${prec.toFixed(3)}   ` +
                `${rec.toFixed(3)}   ${fpr.toFixed(3)}   ${fnr.toFixed(3)}   ` +
                `${((TP + TN) / scored.length).toFixed(3)}`);
  }

  console.log("\nPRODUCTION — the recruiter questions, segment by segment");
  for (const r of rows.filter(x => x.set === "production")) {
    console.log(`  "${r.q.slice(0, 64)}"`);
    for (const s of r.segments) {
      const stage = s.top1 >= RESOLVED ? "2 resolved"
        : s.wouldDiscard ? "3 discarded"
        : names.some(k => s.probes[k]) ? "4 understand" : "5 MODEL";
      const which = names.filter(k => s.probes[k]).join("+") || "—";
      console.log(`    ${stage.padEnd(13)} top1 ${s.top1.toFixed(2)} ${String(s.label).padEnd(14)} ` +
                  `${which.padEnd(22)} ${s.text.slice(0, 44)}`);
    }
  }
};

main().catch(err => { console.error(err); process.exit(1); });
