/**
 * The retrieval floor, and the stage-2 bar that sits on top of it.
 *
 *   npm --prefix server run measure-floor
 *   npm --prefix server run measure-floor -- --refeature
 *
 * Free. One retrieval pass at the library's ABSOLUTE_FLOOR, then every
 * floor and bar swept offline over the stored scores. No model calls.
 *
 * ── Why this exists ────────────────────────────────────────────────────
 *
 * CONFIG.RETRIEVAL is `{ floor: 0.70 }`. Nothing scoring below that is
 * ever returned, so the observed per-segment score distribution is a
 * narrow band — p25 0.703, p50 0.735, p75 0.775 — and a "stop here, this
 * segment found its answer" threshold has almost no room to work in. A
 * sweep of that threshold from 0.60 to 0.70 produced identical numbers,
 * which is not a property of the threshold: it is the floor, truncating
 * the distribution before anything can be measured on it.
 *
 * Two questions follow, and they are separate:
 *
 *   1. Does a LOWER FLOOR put the answering document in front of the
 *      answer more often? Retrieval recall is the ceiling on everything
 *      downstream; if it rises, every later stage has less to repair.
 *   2. Below the floor, does the score SEPARATE hits from misses? A bar
 *      is only worth having if the two classes sit in different places.
 *
 * ── The structural catch, stated before the numbers ────────────────────
 *
 * Rows reaching the answer are capped at MAX_OUTPUT_ROWS (12) and ranked
 * by score. So for a query that already returns 12 rows at floor 0.70,
 * lowering the floor changes NOTHING — the twelve best are the same twelve.
 * A lower floor can only help queries that come back short. The report
 * prints that population first, because it bounds the whole experiment:
 * whatever the floor is set to, it cannot do more than fill empty slots.
 *
 * Grading is the corpus's own `documentId`, and a hit is the answering
 * document appearing anywhere in the rows the answer receives — every row
 * reaches the prompt (serializeQueryContext.js:359), not a top four.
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
import { MAX_OUTPUT_ROWS, ABSOLUTE_FLOOR } from "@williambrendel/llms/src/VectorStore/constants.js";

import { load, PRODUCTION, SERVER_DIR } from "./eval-dataset.js";

const CACHE = path.join(SERVER_DIR, "baselines/floor.json");
const refeature = process.argv.includes("--refeature");

const FLOORS = [0.30, 0.40, 0.50, 0.55, 0.60, 0.65, 0.70];
const LIVE_FLOOR = CONFIG.RETRIEVAL.floor;

const build = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  // Retrieve once, as deep as the library permits. Every candidate floor
  // is then a filter over these stored scores rather than another pass.
  const deep = { ...CONFIG.RETRIEVAL, floor: ABSOLUTE_FLOOR };

  const probe = async (q) => {
    const analysis = await analyzeQuery(q);
    const segments = analysis.segments ?? [];
    const perSegment = [];
    for (const seg of segments) {
      perSegment.push(seg.vec ? await vsearch(store, seg.vec, deep) : []);
    }
    return {
      n: segments.length,
      // Union of everything above ABSOLUTE_FLOOR, scores kept.
      union: (perSegment.length ? unionHits(perSegment) : [])
        .map(h => ({ id: h.documentId, s: h.score })),
      // Per segment, the best score it saw — for the bar sweep.
      segTop: perSegment.map(hits => hits[0]?.score ?? 0),
      texts: segments.map(s => s.text ?? ""),
    };
  };

  const { paraphrases } = load();
  const rows = [];
  for (const it of paraphrases) {
    rows.push({ q: it.q, documentId: it.documentId, set: "paraphrases", ...(await probe(it.q)) });
  }
  for (const { q } of PRODUCTION) {
    rows.push({ q, documentId: null, set: "production", ...(await probe(q)) });
  }
  fs.writeFileSync(CACHE, `${JSON.stringify({ built: new Date().toISOString(), rows }, null, 1)}\n`);
  return rows;
};

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : "—");

/** The rows the answer would receive at this floor. */
const rowsAt = (r, floor) => r.union.filter(h => h.s >= floor).slice(0, MAX_OUTPUT_ROWS);

const main = async () => {
  const rows = !refeature && fs.existsSync(CACHE)
    ? JSON.parse(fs.readFileSync(CACHE, "utf8")).rows
    : await build();

  const scored = rows.filter(r => r.documentId);
  console.log(`${scored.length} labelled queries, retrieved once at ABSOLUTE_FLOOR ${ABSOLUTE_FLOOR}`);
  console.log(`live floor is ${LIVE_FLOOR}\n`);

  // ── The bound: who can a lower floor even help? ──────────────────────
  const full = scored.filter(r => rowsAt(r, LIVE_FLOOR).length >= MAX_OUTPUT_ROWS);
  const short = scored.filter(r => rowsAt(r, LIVE_FLOOR).length < MAX_OUTPUT_ROWS);
  console.log(`THE BOUND — at the live floor, ${full.length}/${scored.length} queries ` +
              `(${pct(full.length, scored.length)}) already return the full ${MAX_OUTPUT_ROWS} rows.`);
  console.log(`  For those, lowering the floor changes nothing: the best ${MAX_OUTPUT_ROWS} are`);
  console.log(`  the same ${MAX_OUTPUT_ROWS}. Only the ${short.length} short queries ` +
              `(${pct(short.length, scored.length)}) can move,`);
  const shortMiss = short.filter(r => !rowsAt(r, LIVE_FLOOR).map(h => h.id).includes(r.documentId));
  console.log(`  and of those only the ${shortMiss.length} that currently MISS have anything to gain.`);

  // ── Question 1: does a lower floor raise retrieval recall? ───────────
  console.log("\nQUESTION 1 — does a lower floor put the answering document in front of the answer?\n");
  console.log("  floor   hit    recall    mean rows   queries that gained");
  const baseHit = new Set(scored.filter(r => rowsAt(r, LIVE_FLOOR).map(h => h.id).includes(r.documentId)).map(r => r.q));
  for (const f of FLOORS) {
    const hit = scored.filter(r => rowsAt(r, f).map(h => h.id).includes(r.documentId));
    const gained = hit.filter(r => !baseHit.has(r.q)).length;
    const meanRows = scored.reduce((a, r) => a + rowsAt(r, f).length, 0) / scored.length;
    console.log(`  ${f.toFixed(2)}  ${String(hit.length).padStart(4)}   ` +
                `${pct(hit.length, scored.length).padStart(6)}   ${meanRows.toFixed(1).padStart(5)}      ` +
                `${f < LIVE_FLOOR ? `+${gained}` : f === LIVE_FLOOR ? "(live)" : ""}`);
  }

  // ── Question 2: does the score separate hits from misses? ────────────
  //
  // For every query, the rank and score at which the answering document
  // appears. If hits sit high and misses' best rows sit low, a bar works.
  // If they overlap, no threshold on this score can separate them.
  console.log("\nQUESTION 2 — below the floor, does the score separate hits from misses?\n");
  const withTarget = [];
  for (const r of scored) {
    const i = r.union.findIndex(h => h.id === r.documentId);
    if (i >= 0) withTarget.push({ q: r.q, rank: i + 1, score: r.union[i].s, top1: r.union[0]?.s ?? 0 });
  }
  const quant = (xs, p) => xs.slice().sort((a, b) => a - b)[Math.floor(p * (xs.length - 1))];
  const targetScores = withTarget.map(x => x.score);
  const missTop1 = scored
    .filter(r => !r.union.some(h => h.id === r.documentId))
    .map(r => r.union[0]?.s ?? 0);
  console.log(`  answering document is somewhere above ${ABSOLUTE_FLOOR} for ` +
              `${withTarget.length}/${scored.length} queries (${pct(withTarget.length, scored.length)})`);
  console.log(`  its score when present:   p10 ${quant(targetScores, 0.1).toFixed(3)}  ` +
              `p50 ${quant(targetScores, 0.5).toFixed(3)}  p90 ${quant(targetScores, 0.9).toFixed(3)}`);
  if (missTop1.length) {
    console.log(`  best score when ABSENT:   p10 ${quant(missTop1, 0.1).toFixed(3)}  ` +
                `p50 ${quant(missTop1, 0.5).toFixed(3)}  p90 ${quant(missTop1, 0.9).toFixed(3)}`);
    console.log("  Overlapping ranges mean no bar on this score separates the two.");
  }
  const deepRank = withTarget.filter(x => x.rank > MAX_OUTPUT_ROWS);
  console.log(`\n  ${deepRank.length} queries have the answering document ranked below ` +
              `${MAX_OUTPUT_ROWS} —`);
  console.log(`  those are unreachable at ANY floor, because the cap cuts them, not the floor.`);

  // ── The stage-2 bar, now with a floor that leaves room for it ────────
  console.log("\nSTAGE-2 BAR — per-segment 'this one is resolved', at each floor\n");
  console.log("  floor   bar    segments resolved");
  for (const f of [0.50, 0.60, LIVE_FLOOR]) {
    for (const bar of [0.55, 0.65, 0.75, 0.85]) {
      if (bar < f) continue;
      let res = 0, tot = 0;
      for (const r of scored) {
        for (const t of r.segTop) { tot++; if (t >= f && t >= bar) res++; }
      }
      console.log(`  ${f.toFixed(2)}   ${bar.toFixed(2)}   ${String(res).padStart(4)}/${tot}  ${pct(res, tot)}`);
    }
  }
};

main().catch(err => { console.error(err); process.exit(1); });
