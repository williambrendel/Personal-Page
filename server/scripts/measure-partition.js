/**
 * Does splitting the query beat not splitting it?
 *
 *   npm --prefix server run measure-partition
 *
 * Free. Embeddings and dot products, no model calls, no network.
 *
 * ── The question ────────────────────────────────────────────────────────
 *
 * The analyzer splits a query into segments and retrieves on each, then
 * unions the hits. That is a bet: that two focused searches beat one broad
 * one. The bet has never been checked against the alternative, because the
 * alternative — one embedding of the whole query — is not a code path that
 * exists. So this script builds it and runs both.
 *
 * A separate measurement (measure-segments) found that the FACT of
 * splitting does not predict retrieval failure. That is not the same claim
 * as "the splits are bad", and it must not be read as one: a partitioner
 * could cut perfectly and still have "did it cut?" be uninformative about
 * anything. This file is the measurement that can speak to split QUALITY,
 * by comparing against the no-split baseline on the same questions with
 * the same budget.
 *
 *   SPLIT     union of per-segment hits, which is what the server does.
 *   WHOLE     one embedding of the entire query, one search.
 *
 * Both capped at MAX_OUTPUT_ROWS, both graded the same way: does the
 * answering document appear anywhere in the rows the answer would receive?
 * Graded on documentId, which the corpus states, so no opinion is involved.
 *
 * ── What a verdict means ────────────────────────────────────────────────
 *
 * HURTS   whole finds the target, split does not. Splitting destroyed
 *         information — the likeliest cause being a cut that left each
 *         half unintelligible on its own ("What qualifications does he
 *         hold," / "which universities did he attend?").
 * HELPS   split finds it, whole does not. Two focused searches earned
 *         their keep.
 * Counts of each, on multi-segment queries only, is the answer. On
 * single-segment queries the two paths are the same search and any
 * difference is noise, so they are reported apart rather than averaged in.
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
import unionHits from "@williambrendel/llms/src/actions/query/unionHits.js";
import embedQuery from "@williambrendel/llms/src/xenova/embedQuery.js";
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

import { load, PRODUCTION, SERVER_DIR } from "./eval-dataset.js";

const CACHE = path.join(SERVER_DIR, "baselines/partition.json");
const refeature = process.argv.includes("--refeature");

const ids = (hits) => hits.slice(0, MAX_OUTPUT_ROWS).map(h => h.documentId);

const build = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  const probe = async (q) => {
    const analysis = await analyzeQuery(q);
    const segments = analysis.segments ?? [];

    // SPLIT — every segment that carries a vector, unioned. Deliberately
    // not gated on shouldSearchSegment: the question here is what
    // partitioning costs or buys, not what the discard rule costs.
    const perSegment = [];
    for (const seg of segments) {
      if (seg.vec) perSegment.push(await search(store, seg.vec, CONFIG.RETRIEVAL));
    }
    const split = perSegment.length ? unionHits(perSegment) : [];

    // WHOLE — one embedding, one search. Through unionHits too, so both
    // sides go through identical merging and capping.
    const whole = unionHits([await search(store, await embedQuery(q), CONFIG.RETRIEVAL)]);

    return {
      n: segments.length,
      splitIds: ids(split),
      wholeIds: ids(whole),
      splitTop1: split[0]?.score ?? 0,
      wholeTop1: whole[0]?.score ?? 0,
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

const main = async () => {
  const rows = !refeature && fs.existsSync(CACHE)
    ? JSON.parse(fs.readFileSync(CACHE, "utf8")).rows
    : await build();

  const scored = rows.filter(r => r.documentId);
  for (const r of scored) {
    r.splitHit = r.splitIds.includes(r.documentId);
    r.wholeHit = r.wholeIds.includes(r.documentId);
  }

  const report = (label, set) => {
    if (!set.length) return;
    const s = set.filter(r => r.splitHit).length;
    const w = set.filter(r => r.wholeHit).length;
    const hurts = set.filter(r => r.wholeHit && !r.splitHit);
    const helps = set.filter(r => r.splitHit && !r.wholeHit);
    console.log(`\n${label} — ${set.length} queries`);
    console.log(`  SPLIT  (what the server does) finds the target  ${String(s).padStart(4)}  ${pct(s, set.length)}`);
    console.log(`  WHOLE  (one embedding, no split)               ${String(w).padStart(4)}  ${pct(w, set.length)}`);
    console.log(`  splitting HELPS ${helps.length}, HURTS ${hurts.length}  → net ${w - s >= 0 ? "-" : "+"}${Math.abs(s - w)} for splitting`);
    return { helps, hurts };
  };

  report("ALL LABELLED", scored);
  const multi = scored.filter(r => r.n > 1);
  const single = scored.filter(r => r.n <= 1);
  const m = report("MULTI-SEGMENT ONLY (where partitioning does anything)", multi);
  report("SINGLE-SEGMENT (both paths are the same search; sanity check)", single);

  if (m?.hurts.length) {
    console.log("\nWHERE SPLITTING DESTROYED THE ANSWER — whole found it, split lost it");
    for (const r of m.hurts.slice(0, 12)) {
      console.log(`  want ${r.documentId}`);
      console.log(`    whole top1 ${r.wholeTop1.toFixed(2)} | split top1 ${r.splitTop1.toFixed(2)}`);
      r.texts.forEach((t, i) => console.log(`    seg ${i + 1}: ${t.slice(0, 66)}`));
    }
    if (m.hurts.length > 12) console.log(`  … and ${m.hurts.length - 12} more`);
  }

  if (m?.helps.length) {
    console.log("\nWHERE SPLITTING EARNED ITS KEEP — split found it, whole missed");
    for (const r of m.helps.slice(0, 8)) {
      console.log(`  want ${r.documentId}`);
      r.texts.forEach((t, i) => console.log(`    seg ${i + 1}: ${t.slice(0, 66)}`));
    }
    if (m.helps.length > 8) console.log(`  … and ${m.helps.length - 8} more`);
  }

  console.log("\nPRODUCTION — how the recruiter questions get cut");
  for (const r of rows.filter(x => x.set === "production")) {
    console.log(`  split top1 ${r.splitTop1.toFixed(2)}  whole top1 ${r.wholeTop1.toFixed(2)}  (${r.n} seg)`);
    r.texts.forEach((t, i) => console.log(`    seg ${i + 1}: ${t.slice(0, 70)}`));
  }
};

main().catch(err => { console.error(err); process.exit(1); });
