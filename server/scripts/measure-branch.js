/**
 * Score the branch that ALREADY EXISTS in app.js, and the proposed widening
 * of its gate. No second cascade.
 *
 *   npm --prefix server run measure-branch            free, no model calls
 *   npm --prefix server run measure-branch -- --live  adds the model check
 *
 * ── The branch ──────────────────────────────────────────────────────────
 *
 * app.js, after engine.ask returns:
 *
 *   const cited = (body.answer || []).map(c => c?.source).filter(Boolean);
 *   if (!cited.length && hiring) { …ask the visitor what the role owns… }
 *
 * Two conjuncts. The LEFT one — the answer cited no document — says the
 * corpus came up empty. The RIGHT one — `HIRING.test(query)` — is a gate
 * deciding who gets the better treatment when it does.
 *
 * The proposal is to change only the right conjunct, from `hiring` to
 * `onDomain`, and to reformulate-and-retry inside the branch instead of
 * handing the visitor a question. So the right conjunct is what this
 * measures, and the left one is held fixed — it is identical in both
 * variants and cancels out of the comparison.
 *
 * ── Why --live exists ───────────────────────────────────────────────────
 *
 * Holding the left conjunct fixed is only honest if it ever fires. The
 * label used here is "the corpus answers this and retrieval as typed misses
 * the right document" — but retrieval missing the RIGHT document is not the
 * same as retrieving NOTHING. A question can return eleven healthy rows,
 * none of them the one that answers it, and the model will happily cite one
 * of the eleven. `cited.length` is then 1, the branch does not fire, and
 * widening its gate changes nothing whatsoever.
 *
 * That is the load-bearing unknown, it costs a model call per question to
 * settle, and no amount of free retrieval arithmetic substitutes for it.
 * `--live` runs engine.ask on a small sample and reports how often the left
 * conjunct is actually true. Everything above it in this file is free.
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
import { retrieve } from "@williambrendel/llms/src/actions/query/index.js";
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

import { HIRING } from "../server/company-context.js";
import { load, PRODUCTION, OFF_DOMAIN, SERVER_DIR } from "./eval-dataset.js";

const CACHE = path.join(SERVER_DIR, "baselines/branch-signals.json");
const refeature = process.argv.includes("--refeature");
const live = process.argv.includes("--live");
const LIVE_SAMPLE = 24;

/** The right conjunct, as it is today and as proposed. */
const GATES = {
  "hiring (today)": s => s.hiring,
  "onDomain (proposed)": s => s.onDomain,
  "hiring OR onDomain": s => s.hiring || s.onDomain,
  "always (no gate)": () => true,
};

const build = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store, resolver] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  const probe = async (q) => {
    const analysis = await analyzeQuery(q);
    const { results } = await retrieve({
      analysis, store, resolver,
      searchOptions: CONFIG.RETRIEVAL, maxOutputRows: MAX_OUTPUT_ROWS,
    });
    const labels = (analysis.segments ?? []).map(s => s.classification?.label);
    return {
      rows: results.length,
      top1: results[0]?.score ?? 0,
      hiring: HIRING.test(q),
      onDomain: labels.some(l => l && l !== "CONVERSATIONAL" && l !== "GREETING"),
      // EVERY row, because every row reaches the answer prompt:
      // serializeQueryContext.js:359 serializes all of `results`, capped
      // at MAX_OUTPUT_ROWS (12). An earlier version of this label used
      // the top four and so counted a document found at rank 5 as a
      // miss, which it is not.
      all: results.map(r => r.documentId),
      top4: results.slice(0, 4).map(r => r.documentId),
    };
  };

  const { paraphrases } = load();
  const rows = [];
  for (const it of paraphrases) {
    const s = await probe(it.q);
    rows.push({
      q: it.q, set: "paraphrases", documentId: it.documentId,
      y: s.all.includes(it.documentId) ? 0 : 1,
      y4: s.top4.includes(it.documentId) ? 0 : 1, s,
    });
  }
  for (const q of OFF_DOMAIN) {
    rows.push({ q, set: "off-domain", documentId: null, y: 0, s: await probe(q) });
  }
  for (const { truth, q } of PRODUCTION) {
    rows.push({ q, set: "production", documentId: null, y: truth === "HAIKU" ? 1 : 0, s: await probe(q) });
  }
  fs.writeFileSync(CACHE, `${JSON.stringify({ built: new Date().toISOString(), rows }, null, 1)}\n`);
  return rows;
};

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : "—");

const main = async () => {
  const rows = !refeature && fs.existsSync(CACHE)
    ? JSON.parse(fs.readFileSync(CACHE, "utf8")).rows
    : await build();

  const pos = rows.filter(r => r.y === 1);
  const neg = rows.filter(r => r.y === 0);
  console.log(`${rows.length} labelled questions — ${pos.length} the corpus answers and ` +
              `retrieval misses, ${neg.length} it handles\n`);

  // ── The gate, measured where it is actually consulted ────────────────
  //
  // The left conjunct is held fixed, so this is the gate's behaviour on
  // questions that have already reached the empty-citation branch.
  console.log("THE RIGHT CONJUNCT — who gets through the gate\n");
  console.log("  gate                   admits retrieval-miss   admits retrieval-fine");
  for (const [name, g] of Object.entries(GATES)) {
    const tp = pos.filter(r => g(r.s)).length;
    const fp = neg.filter(r => g(r.s)).length;
    console.log(`  ${name.padEnd(22)} ${String(tp).padStart(5)}/${String(pos.length).padEnd(4)} ` +
                `${pct(tp, pos.length).padStart(7)}   ${String(fp).padStart(5)}/${String(neg.length).padEnd(4)} ` +
                `${pct(fp, neg.length).padStart(7)}`);
  }

  // Off-domain is the one place a wider gate could leak: "what is 2 + 2?"
  // must not reach a reformulate-and-retry path.
  console.log("\nOFF-DOMAIN LEAK — a wider gate must still refuse these");
  for (const r of rows.filter(x => x.set === "off-domain")) {
    console.log(`  hiring ${r.s.hiring ? "Y" : "n"}  onDomain ${r.s.onDomain ? "Y" : "n"}   ${r.q}`);
  }

  console.log("\nPRODUCTION — the questions that answered badly");
  for (const r of rows.filter(x => x.set === "production")) {
    console.log(`  ${r.y === 1 ? "miss" : "fine"}  hiring ${r.s.hiring ? "Y" : "n"}  ` +
                `onDomain ${r.s.onDomain ? "Y" : "n"}  rows ${String(r.s.rows).padStart(2)}  ` +
                `top1 ${r.s.top1.toFixed(2)}  ${r.q.slice(0, 58)}`);
  }

  // ── The left conjunct, free upper bound ──────────────────────────────
  //
  // rows === 0 means there is nothing to cite, so !cited.length is
  // certainly true. Any other row count leaves it open, which is what
  // --live settles.
  const empty = rows.filter(r => r.s.rows === 0);
  const emptyPos = empty.filter(r => r.y === 1);
  console.log(`\nTHE LEFT CONJUNCT, free bound — ${empty.length}/${rows.length} questions ` +
              `retrieve nothing at all (${pct(empty.length, rows.length)}),`);
  console.log(`  of which ${emptyPos.length} are retrieval misses. On those the branch ` +
              `fires for certain.`);
  const missWithRows = pos.filter(r => r.s.rows > 0).length;
  console.log(`  The other ${missWithRows} misses return rows the model can cite instead, ` +
              `so whether\n  the branch fires at all is unknown without a model call. ` +
              `Run with --live.`);

  if (!live) return;

  // ── The left conjunct, measured ──────────────────────────────────────
  console.log(`\n── --live: calling engine.ask on ${LIVE_SAMPLE} questions ──\n`);
  const { default: getEngine } = await import("../server/engine.js");
  const engine = await getEngine();

  // Sample the questions the proposal is about: retrieval misses that still
  // return rows. Those are the ones where the branch may silently not fire.
  const candidates = pos.filter(r => r.s.rows > 0);
  const step = Math.max(1, Math.floor(candidates.length / LIVE_SAMPLE));
  const sample = candidates.filter((_, i) => i % step === 0).slice(0, LIVE_SAMPLE);

  let fired = 0;
  let rightAnyway = 0;
  for (const r of sample) {
    const hiring = HIRING.test(r.q);
    const result = await engine.ask(r.q, { history: [] });
    const cited = (result.answer || []).map(c => c?.source).filter(Boolean);
    const branchFires = !cited.length;
    if (branchFires) fired++;
    console.log(`  ${branchFires ? "FIRES " : "quiet "} cited ${cited.length}  ` +
                `rows ${String(r.s.rows).padStart(2)}  gate ${hiring ? "hiring" : "onDomain-only"}  ` +
                `${r.q.slice(0, 48)}`);
    // A source is { documentId, range }, which is what followUpsFor wants.
    const ids = [...new Set(cited.map(c => c?.documentId).filter(Boolean))];
    if (ids.length) console.log(`           cited instead: ${ids.slice(0, 3).join(", ")}`);
    if (ids.includes(r.documentId)) rightAnyway++;
    console.log(`           wanted:        ${r.documentId}`);
  }

  if (rightAnyway) {
    console.log(`\n  ${rightAnyway}/${sample.length} cited the wanted document anyway, so the ` +
                `label is pessimistic even now.`);
  }
  console.log(`\n  branch fires on ${fired}/${sample.length} (${pct(fired, sample.length)}) ` +
              `of the misses that still return rows.`);
  console.log("  If that number is low, widening the gate is not the change to make:");
  console.log("  the branch is unreachable for these and the fix belongs upstream,");
  console.log("  at retrieval or at the citation test, not at the gate.");
};

main().catch(err => { console.error(err); process.exit(1); });
