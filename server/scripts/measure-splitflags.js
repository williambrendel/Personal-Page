/**
 * The split flags the analyzer already sets, and nobody reads.
 *
 *   npm --prefix server run measure-splitflags
 *
 * Free. Analyzer and retrieval only — no model calls, no network.
 *
 * ── What is already there ──────────────────────────────────────────────
 *
 * buildAnalyzeQuery returns, on every query:
 *
 *   multiPart      isMultiPart fired: the query looks like several asks.
 *   splitOk        greedySplit actually produced more than one segment.
 *   needsLLMSplit  multiPart && !splitOk — "the regex could not find
 *                  boundaries the heuristic insists are there".
 *   splitBy        "greedy" | "llm" | null.
 *
 * and it accepts a `splitWithLLM` escalation hook. That is the design of
 * "do not split, but flag that it probably should have": report the
 * uncertainty instead of guessing, and let a later stage decide.
 *
 * Neither this server nor llms' own pipelines reads any of those fields,
 * and `splitWithLLM` is never passed. So the flag is computed on every
 * request and discarded. This measures what it is worth.
 *
 * ── The three questions ────────────────────────────────────────────────
 *
 *   1. How often does needsLLMSplit fire?
 *   2. When it fires, is retrieval measurably worse? If not, the flag is
 *      a true statement nobody needs to act on.
 *   3. Does it fire on the FUSED case — a preamble glued to a question
 *      because the next word was lowercase? That is the failure costing
 *      ~40 points of recall, so if the existing flag already catches it,
 *      wiring it up is the whole fix. If it does not, the detector needs
 *      the extra signal (several interrogatives, no punctuation between
 *      them) before the flag is worth anything.
 *
 * Question 3 is the one that decides between "wire up what exists" and
 * "the detector needs widening", and they are very different amounts of
 * work, so it is worth the measurement rather than a guess.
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

import { load, PRODUCTION, SERVER_DIR } from "./eval-dataset.js";

const CACHE = path.join(SERVER_DIR, "baselines/split-flags.json");
const refeature = process.argv.includes("--refeature");

const build = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store, resolver] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  const probe = async (q, documentId) => {
    const a = await analyzeQuery(q);
    const { results } = await retrieve({
      analysis: a, store, resolver,
      searchOptions: CONFIG.RETRIEVAL, maxOutputRows: MAX_OUTPUT_ROWS,
    });
    return {
      multiPart: !!a.multiPart,
      splitOk: !!a.splitOk,
      needsLLMSplit: !!a.needsLLMSplit,
      splitBy: a.splitBy ?? null,
      nSeg: (a.segments ?? []).length,
      rows: results.length,
      hasTarget: documentId ? results.some(r => r.documentId === documentId) : null,
    };
  };

  const rows = [];
  const { paraphrases } = load();
  for (const it of paraphrases) {
    rows.push({ q: it.q, set: "paraphrases", documentId: it.documentId, ...(await probe(it.q, it.documentId)) });
  }

  // The composites, because they are the only place the FUSED case is
  // isolated with its correct partition known.
  const cfile = path.join(SERVER_DIR, "baselines/composites.json");
  if (fs.existsSync(cfile)) {
    for (const it of JSON.parse(fs.readFileSync(cfile, "utf8")).items) {
      const ask = it.parts.find(p => p.kind === "ask");
      const p = await probe(it.q, ask?.documentId ?? null);
      rows.push({
        q: it.q, set: `composite:${it.family}`, documentId: ask?.documentId ?? null,
        expectedSeg: it.parts.length, ...p,
      });
    }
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

  const para = rows.filter(r => r.set === "paraphrases");
  const comp = rows.filter(r => r.set.startsWith("composite:"));

  // ── Q1: how often ────────────────────────────────────────────────────
  console.log("QUESTION 1 — how often each flag fires\n");
  console.log("  set                  n   multiPart  splitOk   needsLLMSplit");
  const sets = ["paraphrases", ...new Set(comp.map(r => r.set))];
  for (const s of sets) {
    const set = rows.filter(r => r.set === s);
    if (!set.length) continue;
    console.log(`  ${s.padEnd(20)} ${String(set.length).padStart(3)}  ` +
                `${pct(set.filter(r => r.multiPart).length, set.length).padStart(8)}  ` +
                `${pct(set.filter(r => r.splitOk).length, set.length).padStart(8)}  ` +
                `${pct(set.filter(r => r.needsLLMSplit).length, set.length).padStart(10)}`);
  }

  // ── Q2: does it predict worse retrieval? ─────────────────────────────
  console.log("\nQUESTION 2 — on real paraphrases, does the flag predict worse retrieval?\n");
  const groups = {
    "needsLLMSplit true": para.filter(r => r.needsLLMSplit),
    "needsLLMSplit false": para.filter(r => !r.needsLLMSplit),
    "splitOk true": para.filter(r => r.splitOk),
    "multiPart false (single)": para.filter(r => !r.multiPart),
  };
  console.log("  group                      n    finds the answering document");
  for (const [name, set] of Object.entries(groups)) {
    if (!set.length) { console.log(`  ${name.padEnd(26)} ${String(set.length).padStart(3)}    —`); continue; }
    const hit = set.filter(r => r.hasTarget).length;
    console.log(`  ${name.padEnd(26)} ${String(set.length).padStart(3)}    ` +
                `${String(hit).padStart(3)}/${set.length}  ${pct(hit, set.length)}`);
  }

  // ── Q3: the deciding question ────────────────────────────────────────
  //
  // A composite is FUSED when it produced fewer segments than its parts.
  // Does the existing flag notice?
  const fused = comp.filter(r => r.expectedSeg && r.nSeg < r.expectedSeg);
  const okSplit = comp.filter(r => r.expectedSeg && r.nSeg >= r.expectedSeg);
  console.log("\nQUESTION 3 — does the flag fire on the FUSED case? (the one worth ~40 points)\n");
  console.log(`  fused composites (produced fewer segments than parts): ${fused.length}`);
  console.log(`    multiPart fired      ${String(fused.filter(r => r.multiPart).length).padStart(4)}  ` +
              `${pct(fused.filter(r => r.multiPart).length, fused.length)}`);
  console.log(`    needsLLMSplit fired  ${String(fused.filter(r => r.needsLLMSplit).length).padStart(4)}  ` +
              `${pct(fused.filter(r => r.needsLLMSplit).length, fused.length)}`);
  console.log(`  correctly split composites: ${okSplit.length}`);
  console.log(`    needsLLMSplit fired  ${String(okSplit.filter(r => r.needsLLMSplit).length).padStart(4)}  ` +
              `${pct(okSplit.filter(r => r.needsLLMSplit).length, okSplit.length)}  (should be low)`);

  const blind = fused.filter(r => !r.needsLLMSplit);
  if (blind.length) {
    console.log(`\n  BLIND — fused and the flag did NOT fire (${blind.length}/${fused.length}). ` +
                `These are what the\n  detector would have to be widened to catch:`);
    for (const r of blind.slice(0, 10)) {
      console.log(`    multiPart=${r.multiPart ? "Y" : "n"} seg ${r.nSeg}/${r.expectedSeg}  ${r.q.slice(0, 62)}`);
    }
    if (blind.length > 10) console.log(`    … and ${blind.length - 10} more`);
  }

  console.log("\nPRODUCTION");
  for (const r of rows.filter(x => x.set === "production")) {
    console.log(`  multiPart=${r.multiPart ? "Y" : "n"} splitOk=${r.splitOk ? "Y" : "n"} ` +
                `needsLLMSplit=${r.needsLLMSplit ? "Y" : "n"} seg=${r.nSeg} rows=${String(r.rows).padStart(2)}  ` +
                `${r.q.slice(0, 54)}`);
  }
};

main().catch(err => { console.error(err); process.exit(1); });
