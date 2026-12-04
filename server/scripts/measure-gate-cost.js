/**
 * What would the free triage gate COST in needless model calls?
 *
 *   npm --prefix server run measure-gate-cost
 *
 * Deterministic, local, no model calls, no network.
 *
 * ── Why this exists ─────────────────────────────────────────────────────
 *
 * `measure-triage.js` shows a free signal — "retrieval returned fewer than
 * T rows" — routes 8 of 9 known-bad questions to a rewrite pass, beating
 * the HIRING regex's 5 of 9 and catching three questions that carry no
 * recruiter vocabulary at all.
 *
 * That is only half the question. A gate is also judged on what it costs
 * when it is WRONG, and thirteen hand-picked good questions prove nothing
 * about that. If the gate fires on a fifth of ordinary traffic, every one
 * of those is a Haiku call this page did not need to make, on a public
 * endpoint with a 600/day cap.
 *
 * ── The test set, and why it is the right one ───────────────────────────
 *
 * Not invented questions. Three banks the repo already trusts:
 *
 *   sections   198 — the questions the corpus is literally written to
 *              answer: every `## heading` in data/markdowns. If retrieval
 *              cannot serve these, retrieval is broken, so EVERY fire here
 *              is a false positive by construction.
 *   chips      764 — the follow-up questions the page offers visitors.
 *              `server/starters.js` treats a chip as a promise: the page
 *              offered the question, so there must be an answer behind it.
 *              A fire here is a question the page advertises and would
 *              then pay a model call to understand.
 *   golden      19 — the retrieval gate's own queries, phrased the way
 *              visitors actually type rather than the way the corpus is
 *              written ("what did you do at Snap?").
 *
 * Read the output as a cost estimate: fire rate is the fraction of normal
 * traffic that would pay for a rewrite pass it did not need.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import CONFIG from "../config.js";

// AFTER config, which sets XENOVA_CACHE_DIR.
import { ready as runtimeReady } from "@williambrendel/llms/src/xenova/env.js";
import VectorStore from "@williambrendel/llms/src/VectorStore/index.js";
import SectionResolver from "@williambrendel/llms/src/actions/query/SectionResolver.js";
import buildAnalyze from "@williambrendel/llms/src/xenova/buildAnalyzeQuery/index.js";
import prewarm from "@williambrendel/llms/src/xenova/prewarm.js";
import { retrieve } from "@williambrendel/llms/src/actions/query/index.js";
import { condense } from "@williambrendel/llms/src/pipelines/rag/history.js";
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.dirname(HERE);

const THRESHOLDS = [1, 2, 3, 6];

const load = () => {
  const followUps = JSON.parse(
    fs.readFileSync(path.join(SERVER_DIR, "data/follow-ups.questions.json"), "utf8"),
  );
  const sections = Object.keys(followUps)
    .filter(k => k.includes("#"))
    .map(k => k.split("#").slice(1).join("#"));
  // A chip is only ever clicked after the section it hangs off, so the
  // engine condenses it against that turn before retrieval. Measuring a
  // chip bare measures a request that never happens: "So what do you do
  // about it?" retrieves nothing alone and plenty after condensing.
  const chips = Object.entries(followUps).flatMap(([key, list]) => {
    const parent = key.includes("#") ? key.split("#").slice(1).join("#") : null;
    return (Array.isArray(list) ? list : [])
      .filter(q => typeof q === "string")
      .map(q => (parent ? condense(q, [{ q: parent, a: "" }]) : q));
  });

  const golden = Object.keys(
    JSON.parse(fs.readFileSync(path.join(SERVER_DIR, "baselines/golden-retrieval.json"), "utf8")),
  );

  return { sections, chips, golden };
};

const main = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);

  const [store, resolver] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  /**
   * Rows AND whether the question is on-domain at all.
   *
   * Zero rows is ambiguous on its own, which the golden set proves: it
   * holds "what's the capital of France?" and "write me a poem about cats"
   * precisely so the no-coverage path stays tested. Those retrieve nothing
   * and must NOT buy a rewrite pass — there is nothing to rewrite. The
   * classifier already separates them for free: junk comes back
   * CONVERSATIONAL, an on-domain question retrieval merely cannot serve
   * comes back TECHNICAL.
   */
  const probe = async (text) => {
    const analysis = await analyzeQuery(text);
    const { results } = await retrieve({
      analysis, store, resolver,
      searchOptions: CONFIG.RETRIEVAL,
      maxOutputRows: MAX_OUTPUT_ROWS,
    });
    const labels = (analysis.segments ?? []).map(s => s.classification?.label);
    const onDomain = labels.some(l => l && l !== "CONVERSATIONAL" && l !== "GREETING");
    return { rows: results.length, onDomain };
  };

  const banks = load();
  console.log(`Loaded ${store.length} documents, ${store.vecDim} dimensions.`);
  console.log(`sections ${banks.sections.length}  chips ${banks.chips.length}  golden ${banks.golden.length}\n`);

  const started = Date.now();
  const measured = {};
  for (const [name, questions] of Object.entries(banks)) {
    const counts = [];
    for (const q of questions) counts.push({ q, ...(await probe(q)) });
    measured[name] = counts;
    process.stdout.write(`  ${name}: ${counts.length} measured\n`);
  }
  const ms = Date.now() - started;
  const total = Object.values(measured).reduce((n, c) => n + c.length, 0);
  console.log(`\n${total} questions retrieved in ${(ms / 1000).toFixed(1)}s ` +
              `(${(ms / total).toFixed(1)} ms each) — all local, no model calls.\n`);

  // ── Which banks the gate actually applies to ─────────────────────────
  //
  // `chips` are never a first question: a visitor clicks one after an
  // answer, so the transcript already carries the context the question
  // leans on, and the engine quotes that transcript to the answer model
  // whether or not retrieval found anything. "Which one matters most to
  // you, and why that one?" needs the turn before it, not a rewrite — and
  // condensing cannot supply it either, because isDependent caps at 9
  // words and most chips are longer. Firing there buys nothing and costs a
  // model call, so the gate is a TURN-0 rule and chips are reported only
  // to show what it would cost if that rule were dropped.
  console.log("FIRE RATE — how often the gate would pay for a rewrite pass");
  console.log("(sections + golden are first-question traffic, where the gate applies;");
  console.log(" chips are follow-ups, shown as the cost of NOT making it turn-0 only)\n");
  console.log("  T    " + Object.keys(measured).map(n => n.padEnd(16)).join(""));
  for (const T of THRESHOLDS) {
    const cells = Object.entries(measured).map(([, counts]) => {
      const fired = counts.filter(c => c.rows < T && c.onDomain).length;
      return `${fired}/${counts.length} (${((fired / counts.length) * 100).toFixed(1)}%)`.padEnd(16);
    });
    console.log(`  ${String(T).padStart(2)}   ${cells.join("")}`);
  }

  // The actual questions that would fire, because a rate hides whether the
  // misfires are a systematic class or a handful of odd phrasings.
  const T = 3;
  console.log(`\nWhat fires at T=${T}, by bank:`);
  for (const [name, counts] of Object.entries(measured)) {
    const fired = counts.filter(c => c.rows < T && c.onDomain);
    console.log(`\n  ${name}: ${fired.length}`);
    for (const f of fired.slice(0, 12)) console.log(`    ${String(f.rows).padStart(2)} rows  ${f.q.slice(0, 76)}`);
    if (fired.length > 12) console.log(`    … and ${fired.length - 12} more`);
  }
};

main().catch(err => { console.error(err); process.exit(1); });
