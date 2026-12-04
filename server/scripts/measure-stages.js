/**
 * Stage 1 and stage 2, each scored against ITS OWN contract.
 *
 *   npm --prefix server run measure-stages
 *   npm --prefix server run measure-stages -- --refeature
 *
 * Free. Embeddings and dot products only — no model calls, no network.
 *
 * ── The rule this file follows ─────────────────────────────────────────
 *
 * A stage is measured on whether IT did its job, given its input and the
 * output expected of that stage alone. Not on whether the pipeline
 * eventually answered well. The earlier scripts here broke that rule: they
 * scored the partitioner, the discard rule and the probes all against one
 * downstream label — "did retrieval end up missing the answering
 * document" — which grades stage 1 on stage 4's work and cannot say
 * whether the partitioner is good or bad at partitioning.
 *
 * Ground truth comes from baselines/composites.json, where every query was
 * assembled from parts whose correct treatment is known, and each part's
 * exact [start,end) range in the query is recorded. So a produced segment
 * is aligned to expected parts by overlapping ranges — exact, not fuzzy.
 *
 * ── Stage 1, the segmenter ─────────────────────────────────────────────
 *
 *   input     the raw query
 *   expected  one segment per `ask` part, no segment straddling two asks
 *
 * Scored on a RATIO, not a pass/fail. A query whose correct partition is
 * five segments and which came back as four is mostly right, and scoring
 * it 0 throws that away — the same verdict a segmenter earns for returning
 * one. So the per-query score is
 *
 *     count = min(produced, expected) / max(produced, expected)
 *
 * which is 1.0 only on an exact count and degrades gently either side.
 *
 * A count ratio cannot see WHERE the cuts fell: two segments split in the
 * wrong place also score 1.0. So a second, boundary-aware ratio is
 * reported beside it —
 *
 *     boundary = (expected parts given exactly one segment of their own)
 *                / (expected parts)
 *
 * Neither replaces the other. A high count with a low boundary means the
 * segmenter is cutting the right NUMBER of times in the wrong PLACES,
 * which no single number would show.
 *
 * The three outcomes below remain as diagnostics, because they say which
 * way a partition went wrong and the ratios do not:
 *
 *   CLEAN      one segment per ask, nothing straddling. Correct.
 *   UNDER      one segment covers two or more asks. Two questions get one
 *              search between them, and the weaker one is never looked up.
 *   OVER       one ask is carved across two or more segments. Each piece is
 *              then searched on its own, and a fragment like "which
 *              school?" has no subject to retrieve on.
 *
 * The `single` family is the sharpest test, because the right answer there
 * is exactly one segment and any split at all is an over-split.
 *
 * ── Stage 2, the scorer ────────────────────────────────────────────────
 *
 *   input     one segment, with its own answering document known
 *   expected  resolve iff that document is in this segment's own hits
 *
 * Measured ONLY on segments that stage 1 aligned cleanly to one ask, and
 * only in the all-ask families. That is deliberate: stage 2's contract
 * assumes a meaningful segment, so feeding it stage 1's mistakes measures
 * stage 1 again. Where stage 1 failed, stage 2 is not scored — the failure
 * is attributed once, to the stage that caused it.
 *
 * Note the truth here is per SEGMENT and per segment's OWN hits, not the
 * union. A union can contain the document because the other half of the
 * query pulled it in, which says nothing about this segment.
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
import { shouldSearchSegment } from "@williambrendel/llms/src/actions/query/index.js";
import { ABSOLUTE_FLOOR } from "@williambrendel/llms/src/VectorStore/constants.js";

import { SERVER_DIR } from "./eval-dataset.js";

const CACHE = path.join(SERVER_DIR, "baselines/stage-signals.json");
const refeature = process.argv.includes("--refeature");
const LIVE_FLOOR = CONFIG.RETRIEVAL.floor;

/** Families where every part is a real question — stage 2's valid input. */
const ALL_ASK = new Set(["single", "two-ask", "three-ask"]);
/** Families reported but never counted against stage 1. See make-composites. */
const LIMIT = new Set(["run-on"]);

const build = async () => {
  const file = path.join(SERVER_DIR, "baselines/composites.json");
  if (!fs.existsSync(file)) {
    throw new Error("No baselines/composites.json — run: npm --prefix server run make-composites");
  }
  const { items } = JSON.parse(fs.readFileSync(file, "utf8"));

  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  // Retrieve as deep as the library allows and keep the scores, so a floor
  // sweep is a filter over stored numbers rather than another pass.
  const deep = { ...CONFIG.RETRIEVAL, floor: ABSOLUTE_FLOOR };

  const rows = [];
  for (const it of items) {
    const analysis = await analyzeQuery(it.q);
    const segs = [];
    for (const seg of analysis.segments ?? []) {
      const text = seg.text ?? "";
      // Exact alignment: where does this segment's text sit in the query?
      // indexOf is safe because assemble() concatenated the parts verbatim.
      // The analyzer can REWRITE a segment (the greeting peel turns
      // "Thanks for taking the time." into "for taking the time"), so its
      // text is not always literally present in the query. indexOf then
      // returns -1, and an earlier version of this file let that pass as
      // start:-1 — which silently reported the expected part as
      // "uncovered", a measurement failure dressed up as a stage failure.
      // Record it as unalignable and count it separately.
      const start = it.q.indexOf(text);
      const hits = seg.vec ? await vsearch(store, seg.vec, deep) : [];
      segs.push({
        text,
        start, end: start < 0 ? -1 : start + text.length,
        label: seg.classification?.label ?? null,
        wouldDiscard: !shouldSearchSegment(seg),
        hits: hits.map(h => ({ id: h.documentId, s: h.score })),
      });
    }
    rows.push({ family: it.family, q: it.q, parts: it.parts, segments: segs });
  }

  fs.writeFileSync(CACHE, `${JSON.stringify({ built: new Date().toISOString(), rows }, null, 1)}\n`);
  return rows;
};

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : "—");
const overlaps = (a, b) => a.start >= 0 && b.start >= 0 && a.start < b.end && b.start < a.end;

/**
 * Align produced segments to expected parts by range overlap, and classify
 * the partition. Returns per-query verdict plus the clean pairings stage 2
 * is allowed to be scored on.
 */
const align = (row) => {
  const asks = row.parts.filter(p => p.kind === "ask");
  const segs = row.segments;

  // Which asks does each segment touch, and vice versa.
  const segToAsks = segs.map(s => asks.filter(a => overlaps(s, a)));
  const askToSegs = asks.map(a => segs.filter(s => overlaps(s, a)));

  const under = segToAsks.filter(list => list.length >= 2).length;   // segment straddles asks
  const over = askToSegs.filter(list => list.length >= 2).length;    // ask carved up
  const uncovered = askToSegs.filter(list => list.length === 0).length;

  // Clean pairs: exactly one segment for this ask, and that segment
  // touches only this ask. Those are stage 2's valid inputs.
  const pairs = [];
  asks.forEach((a, i) => {
    if (askToSegs[i].length !== 1) return;
    const s = askToSegs[i][0];
    if (segToAsks[segs.indexOf(s)].length !== 1) return;
    pairs.push({ ask: a, seg: s });
  });

  const clean = under === 0 && over === 0 && uncovered === 0 && pairs.length === asks.length;

  // The ratios. `expected` is every part, not just the asks: a filler or a
  // URL sentence is its own segment in a correct partition.
  const expected = row.parts.length;
  const produced = segs.length;
  const count = Math.min(produced, expected) / Math.max(produced, expected, 1);

  // Boundary credit: an expected part that got exactly one segment, and
  // that segment touches no other part.
  const own = row.parts.filter((p) => {
    const touching = segs.filter(s => overlaps(s, p));
    if (touching.length !== 1) return false;
    return row.parts.filter(q => overlaps(touching[0], q)).length === 1;
  }).length;
  const boundary = expected ? own / expected : 0;

  return { asks, clean, under, over, uncovered, pairs, count, boundary, produced, expected };
};

const main = async () => {
  const rows = !refeature && fs.existsSync(CACHE)
    ? JSON.parse(fs.readFileSync(CACHE, "utf8")).rows
    : await build();

  const families = [...new Set(rows.map(r => r.family))];
  const aligned = rows.map(r => ({ r, a: align(r) }));
  const alignOK = (x) => x.r.segments.every(s => s.start >= 0);

  // Measurement health first. A segment whose text is not literally in the
  // query cannot be aligned, so any query containing one is excluded from
  // the stage-1 verdict rather than counted against it.
  const unalignable = rows.filter(r => r.segments.some(s => s.start < 0));
  if (unalignable.length) {
    console.log(`NOTE — ${unalignable.length}/${rows.length} queries contain a segment the ` +
                `analyzer rewrote, so its\n  text is not literally in the query and cannot be ` +
                `range-aligned. Excluded from\n  the stage-1 verdict below, not counted as ` +
                `a segmenter error.\n`);
  }

  // ── STAGE 1 ──────────────────────────────────────────────────────────
  console.log("STAGE 1 — THE SEGMENTER");
  console.log("  input: the raw query.  expected: one segment per ask, none straddling two.\n");
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  console.log("  family        n   count   boundary | exact   OVER   UNDER  uncov");
  for (const f of families) {
    const set = aligned.filter(x => x.r.family === f && alignOK(x));
    if (!set.length) continue;
    const clean = set.filter(x => x.a.clean).length;
    const over = set.filter(x => x.a.over > 0).length;
    const under = set.filter(x => x.a.under > 0).length;
    const unc = set.filter(x => x.a.uncovered > 0).length;
    console.log(`  ${f.padEnd(12)} ${String(set.length).padStart(3)}   ` +
                `${mean(set.map(x => x.a.count)).toFixed(3)}   ` +
                `${mean(set.map(x => x.a.boundary)).toFixed(3)}    | ` +
                `${pct(clean, set.length).padStart(6)} ${pct(over, set.length).padStart(6)} ` +
                `${pct(under, set.length).padStart(6)} ${String(unc).padStart(4)}`);
  }
  const allAsk = aligned.filter(x => ALL_ASK.has(x.r.family) && !LIMIT.has(x.r.family) && alignOK(x));
  const cleanAll = allAsk.filter(x => x.a.clean).length;
  const runon = aligned.filter(x => LIMIT.has(x.r.family));
  if (runon.length) {
    const c = runon.filter(x => x.a.clean).length;
    console.log(`\n  run-on is the DOCUMENTED LIMIT, not a defect: greedySplit is specified`);
    console.log(`  to leave an unmarked boundary alone (greedySplit.test.js). ${c}/${runon.length} ` +
                `clean — reported, not counted.`);
  }
  console.log(`\n  On the all-ask families, which is stage 1's own job with nothing else`);
  console.log(`  in the query: count ${mean(allAsk.map(x => x.a.count)).toFixed(3)}, ` +
              `boundary ${mean(allAsk.map(x => x.a.boundary)).toFixed(3)}, ` +
              `exact ${cleanAll}/${allAsk.length} (${pct(cleanAll, allAsk.length)}).`);

  // Scored over everything alignable, which is the number to quote for the
  // segmenter overall.
  const scorable = aligned.filter(x => alignOK(x) && !LIMIT.has(x.r.family));
  console.log(`\n  ALL FAMILIES except the documented run-on limit (${scorable.length} queries):`);
  console.log(`  count ${mean(scorable.map(x => x.a.count)).toFixed(3)}   ` +
              `boundary ${mean(scorable.map(x => x.a.boundary)).toFixed(3)}`);
  const offBy = {};
  for (const x of scorable) {
    const d = x.a.produced - x.a.expected;
    offBy[d] = (offBy[d] || 0) + 1;
  }
  console.log("  produced minus expected:");
  for (const d of Object.keys(offBy).map(Number).sort((a, b) => a - b)) {
    console.log(`    ${d > 0 ? `+${d}` : d}  ${String(offBy[d]).padStart(4)}  ${pct(offBy[d], scorable.length)}`);
  }

  // The single family is the cleanest signal: the right answer is 1.
  const singles = aligned.filter(x => x.r.family === "single");
  const splitSingles = singles.filter(x => x.r.segments.length > 1);
  console.log(`\n  SINGLE-ASK CONTROL — correct output is exactly one segment.`);
  console.log(`  ${splitSingles.length}/${singles.length} (${pct(splitSingles.length, singles.length)}) ` +
              `were split anyway.`);
  for (const x of splitSingles.slice(0, 8)) {
    console.log(`    "${x.r.q.slice(0, 68)}"`);
    x.r.segments.forEach((s, i) => console.log(`      ${i + 1}: ${s.text.slice(0, 62)}`));
  }
  if (splitSingles.length > 8) console.log(`    … and ${splitSingles.length - 8} more`);

  const fused = allAsk.filter(x => x.a.under > 0);
  if (fused.length) {
    console.log(`\n  UNDER-SPLIT — two asks sharing one search:`);
    for (const x of fused.slice(0, 5)) {
      console.log(`    "${x.r.q.slice(0, 70)}"`);
      x.r.segments.forEach((s, i) => console.log(`      ${i + 1}: ${s.text.slice(0, 64)}`));
    }
    if (fused.length > 5) console.log(`    … and ${fused.length - 5} more`);
  }

  // ── STAGE 2 ──────────────────────────────────────────────────────────
  //
  // Only on clean pairings from the all-ask families. Where stage 1 failed,
  // stage 2 is not scored: the failure belongs to stage 1 and counting it
  // twice would hide which stage to fix.
  const pairs = allAsk.flatMap(x => (x.a.clean ? x.a.pairs : []));
  console.log(`\n\nSTAGE 2 — THE SCORER`);
  console.log("  input: one meaningful segment.  expected: resolve iff ITS OWN hits");
  console.log("  contain ITS OWN answering document.\n");
  console.log(`  ${pairs.length} segments qualify — clean partition, all-ask query.`);
  console.log(`  (${allAsk.length - allAsk.filter(x => x.a.clean).length} queries excluded ` +
              `because stage 1 failed on them.)\n`);

  // Truth per segment at a given floor, then the bar as a classifier.
  const truthAt = (p, floor) =>
    p.seg.hits.some(h => h.s >= floor && h.id === p.ask.documentId);

  console.log("  floor  bar    TP   FP   TN   FN   prec    rec     FPR     acc   | truth rate");
  for (const floor of [0.50, 0.60, LIVE_FLOOR]) {
    const truthRate = pairs.filter(p => truthAt(p, floor)).length;
    for (const bar of [0.55, 0.65, 0.70, 0.75, 0.80, 0.85]) {
      if (bar < floor) continue;
      let TP = 0, FP = 0, TN = 0, FN = 0;
      for (const p of pairs) {
        const top1 = p.seg.hits.filter(h => h.s >= floor)[0]?.s ?? 0;
        const says = top1 >= bar;            // stage 2 says "resolved"
        const want = truthAt(p, floor);      // it really is resolved
        if (says && want) TP++; else if (says && !want) FP++;
        else if (!says && !want) TN++; else FN++;
      }
      const prec = TP + FP ? TP / (TP + FP) : 0;
      const rec = TP + FN ? TP / (TP + FN) : 0;
      const fpr = FP + TN ? FP / (FP + TN) : 0;
      console.log(`  ${floor.toFixed(2)}  ${bar.toFixed(2)} ${String(TP).padStart(4)} ` +
                  `${String(FP).padStart(4)} ${String(TN).padStart(4)} ${String(FN).padStart(4)}   ` +
                  `${prec.toFixed(3)}   ${rec.toFixed(3)}   ${fpr.toFixed(3)}   ` +
                  `${((TP + TN) / pairs.length).toFixed(3)}   | ` +
                  `${pct(truthRate, pairs.length)}`);
    }
  }

  // Can the score separate the two classes at all? If the distributions
  // overlap, no bar helps and the fix is not a threshold.
  const q = (xs, p) => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.floor(p * (xs.length - 1))] : 0);
  const top1Of = (p) => p.seg.hits.filter(h => h.s >= LIVE_FLOOR)[0]?.s ?? 0;
  const hit = pairs.filter(p => truthAt(p, LIVE_FLOOR)).map(top1Of);
  const miss = pairs.filter(p => !truthAt(p, LIVE_FLOOR)).map(top1Of);
  console.log(`\n  SEPARATION at the live floor ${LIVE_FLOOR} — can any bar work?`);
  console.log(`    top1 when the segment DID find its document (n=${hit.length}):  ` +
              `p10 ${q(hit, 0.1).toFixed(3)}  p50 ${q(hit, 0.5).toFixed(3)}  p90 ${q(hit, 0.9).toFixed(3)}`);
  console.log(`    top1 when it did NOT (n=${miss.length}):                  ` +
              `p10 ${q(miss, 0.1).toFixed(3)}  p50 ${q(miss, 0.5).toFixed(3)}  p90 ${q(miss, 0.9).toFixed(3)}`);
  console.log("    Overlapping ranges mean the fix is not a threshold on this score.");

  console.log("\n\nSTAGES 3-5 — not scored here. The composite set carries the ground truth");
  console.log("for them (filler/url/name/action parts), but stage 1 and 2 come first:");
  console.log("a later stage measured on top of a broken partition measures the partition.");
};

main().catch(err => { console.error(err); process.exit(1); });
