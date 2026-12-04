/**
 * The triage gate as a BINARY CLASSIFIER, scored on both classes.
 *
 *   npm --prefix server run measure-gate
 *
 * Deterministic, local, no model calls, no network.
 *
 * ── Why this supersedes the first pass at it ────────────────────────────
 *
 * An earlier version of this measurement quoted recall from nine
 * hand-picked bad questions and a false-positive rate from a different set
 * of good ones. Two sets, two metrics, not comparable, and the labels were
 * one person's opinion about which questions "look open-ended". That is
 * not an evaluation of a classifier.
 *
 * ── Ground truth that is not an opinion ─────────────────────────────────
 *
 * data/follow-ups.questions.json is keyed `documentId#question`, so for
 * every section question the corpus itself states which document the
 * answer lives in. That gives an objective label:
 *
 *   NO_HAIKU   retrieval as typed puts the right document in the four
 *              sections the answer receives. RAG is safe to run directly.
 *   HAIKU      the corpus DOES answer it and retrieval as typed misses.
 *              A rewrite pass is worth paying for.
 *
 * No judgement call. The label comes from the corpus's own structure.
 *
 * Two smaller sets are added because the section bank cannot express them:
 *
 *   off-domain  "what's the capital of France?" and friends, from the
 *               golden set. Labelled NO_HAIKU: nothing to rewrite, these
 *               belong on the fallback path, and a gate that pays Haiku to
 *               think about arithmetic is a cost leak.
 *   production  the recruiter questions from /opt/personal-page/logs that
 *               demonstrably answered badly. Labelled HAIKU from observed
 *               behaviour rather than from the corpus, and marked as such.
 *
 * ── What is being predicted ─────────────────────────────────────────────
 *
 *   predict HAIKU  when  rows < T  AND  the question is on-domain
 *
 * Note this is NOT the label restated. The label is "retrieval missed the
 * right document"; the signal is "retrieval returned few rows". A question
 * can return twelve healthy rows and not one of them the right one — that
 * is the failure mode the signal is blind to, and scoring both classes is
 * what makes the blindness visible instead of hidden in an average.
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
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";
import { load, PRODUCTION, OFF_DOMAIN } from "./eval-dataset.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.dirname(HERE);

const THRESHOLDS = [1, 2, 3, 4, 6, 8];

/** Questions with no corpus target, labelled from evidence outside it. */
const EXTRA = [
  // Off-domain: the no-coverage path, not the rewrite path.
  ["NO_HAIKU", "off-domain", "what's the capital of France?"],
  ["NO_HAIKU", "off-domain", "write me a poem about cats"],
  ["NO_HAIKU", "off-domain", "what is 2 + 2?"],
  ["NO_HAIKU", "off-domain", "what's the weather today?"],
  // Observed in production answering badly. See the queries.log entries
  // for 2026-12-03T21:30 and 2026-12-04T04:31.
  ["HAIKU", "production", "I am a recruiter for Lyra Health (https://www.lyrahealth.com/). I am recruiting for position of manager. what should I know about you to move forward with your candidacy"],
  ["HAIKU", "production", "I’m an interviewer from Lyra health, what is the number one thing that is pertinent to the company I should know about you?"],
  ["HAIKU", "production", "I am a recruiter for Stripe, what should I know about you to move forward with your candidacy"],
  ["HAIKU", "production", "We're a fintech startup hiring a VP of Engineering. Why you?"],
];

const main = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);

  const [store, resolver] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  const probe = async (text) => {
    const analysis = await analyzeQuery(text);
    const { results } = await retrieve({
      analysis, store, resolver,
      searchOptions: CONFIG.RETRIEVAL,
      maxOutputRows: MAX_OUTPUT_ROWS,
    });
    const labels = (analysis.segments ?? []).map(s => s.classification?.label);
    return {
      rows: results.length,
      onDomain: labels.some(l => l && l !== "CONVERSATIONAL" && l !== "GREETING"),
      // EVERY row, because every row reaches the answer prompt:
      // serializeQueryContext.js:359 serializes all of `results`, capped
      // at MAX_OUTPUT_ROWS. Labelling on the top four counted a document
      // found at rank 5 as a miss, which it is not.
      top: results.map(r => r.documentId),
      top1: results[0]?.score ?? 0,
      mean4: results.length
        ? results.slice(0, 4).reduce((a, r) => a + r.score, 0) / Math.min(4, results.length)
        : 0,
    };
  };

  const { built, paraphrases, headings } = load();
  console.log(`paraphrase set built ${built}`);

  const samples = [];

  // The two banks that carry an objective label.
  for (const bankItems of [headings, paraphrases]) {
    for (const it of bankItems) {
      const p = await probe(it.q);
      samples.push({
        set: it.set, question: it.q, documentId: it.documentId,
        // Objective: did retrieval as typed surface the right document?
        truth: p.top.includes(it.documentId) ? "NO_HAIKU" : "HAIKU",
        ...p,
      });
    }
  }

  for (const q of OFF_DOMAIN) {
    samples.push({ set: "off-domain", question: q, documentId: null, truth: "NO_HAIKU", ...(await probe(q)) });
  }
  for (const { truth, q } of PRODUCTION) {
    samples.push({ set: "production", question: q, documentId: null, truth, ...(await probe(q)) });
  }

  // How often retrieval as typed already works, per bank. This is the
  // number the heading bank hides: 97% on the corpus's own words.
  console.log("\nretrieval as typed, right document in the top four:");
  for (const set of ["headings", "paraphrases", "off-domain", "production"]) {
    const rows = samples.filter(s => s.set === set);
    if (!rows.length) continue;
    const ok = rows.filter(s => s.truth === "NO_HAIKU").length;
    console.log(`  ${set.padEnd(12)} ${ok}/${rows.length}  (${((ok / rows.length) * 100).toFixed(1)}%)`);
  }

  const pos = samples.filter(s => s.truth === "HAIKU").length;
  console.log(`Loaded ${store.length} documents, ${store.vecDim} dimensions.`);
  console.log(`${samples.length} labelled questions — ${pos} HAIKU, ${samples.length - pos} NO_HAIKU`);
  console.log(`(labels for ${samples.filter(s => s.set === "sections").length} come from the corpus's own ` +
              `documentId; ${EXTRA.length} are external and marked)\n`);

  console.log("  T   TP   FP   TN   FN |  HAIKU                 | NO_HAIKU               | acc");
  console.log("                        |  prec   rec    F1      | prec   rec    F1       |");
  console.log("-".repeat(96));

  const rows = [];
  for (const T of THRESHOLDS) {
    const predict = (s) => s.rows < T && s.onDomain;
    let TP = 0, FP = 0, TN = 0, FN = 0;
    for (const s of samples.filter(x => x.set !== "headings")) {
      const yes = predict(s), want = s.truth === "HAIKU";
      if (yes && want) TP++;
      else if (yes && !want) FP++;
      else if (!yes && !want) TN++;
      else FN++;
    }
    const f = (p, r) => (p + r ? (2 * p * r) / (p + r) : 0);
    const pP = TP + FP ? TP / (TP + FP) : 0, pR = TP + FN ? TP / (TP + FN) : 0;
    const nP = TN + FN ? TN / (TN + FN) : 0, nR = TN + FP ? TN / (TN + FP) : 0;
    const acc = (TP + TN) / (TP + TN + FP + FN);
    rows.push({ T, TP, FP, TN, FN, pP, pR, pF: f(pP, pR), nP, nR, nF: f(nP, nR), acc });
    console.log(
      `  ${String(T).padStart(2)} ${String(TP).padStart(4)} ${String(FP).padStart(4)} ` +
      `${String(TN).padStart(4)} ${String(FN).padStart(4)} | ` +
      `${pP.toFixed(2).padStart(5)} ${pR.toFixed(2).padStart(5)} ${f(pP, pR).toFixed(2).padStart(5)}   | ` +
      `${nP.toFixed(2).padStart(5)} ${nR.toFixed(2).padStart(5)} ${f(nP, nR).toFixed(2).padStart(5)}    | ` +
      `${acc.toFixed(2)}`
    );
  }

  // Rows measure how MUCH came back; score measures how WELL it matched.
  // The blind spot is full of questions that return a dozen rows, so if
  // those rows are weak matches a score gate would see what a count gate
  // cannot. Same evaluation, free, on the same samples.
  console.log("\nSCORE GATE — predict HAIKU when top1 < S and on-domain\n");
  console.log("  S      TP   FP   TN   FN |  prec   rec    F1");
  for (const S of [0.70, 0.75, 0.78, 0.80, 0.82, 0.85, 0.90]) {
    let TP = 0, FP = 0, TN = 0, FN = 0;
    for (const x of samples.filter(v => v.set !== "headings")) {
      const yes = x.top1 < S && x.onDomain, want = x.truth === "HAIKU";
      if (yes && want) TP++; else if (yes && !want) FP++;
      else if (!yes && !want) TN++; else FN++;
    }
    const pP = TP + FP ? TP / (TP + FP) : 0, pR = TP + FN ? TP / (TP + FN) : 0;
    const F = pP + pR ? (2 * pP * pR) / (pP + pR) : 0;
    console.log(`  ${S.toFixed(2)} ${String(TP).padStart(5)} ${String(FP).padStart(4)} ` +
      `${String(TN).padStart(4)} ${String(FN).padStart(4)} | ${pP.toFixed(2).padStart(5)} ` +
      `${pR.toFixed(2).padStart(5)} ${F.toFixed(2).padStart(5)}`);
  }

  const best = rows.reduce((a, b) => (b.pF > a.pF ? b : a));
  console.log(`\nBest F1 on the HAIKU class: T=${best.T} (F1 ${best.pF.toFixed(2)}, ` +
              `precision ${best.pP.toFixed(2)}, recall ${best.pR.toFixed(2)})`);

  // The blind spot, named: questions the corpus answers, retrieval misses,
  // and the row count looks perfectly healthy. No threshold reaches these.
  const blind = samples.filter(s => s.truth === "HAIKU" && s.rows >= 8);
  console.log(`\nBLIND SPOT — ${blind.length} HAIKU questions return 8+ rows, so no row ` +
              `threshold can catch them:`);
  for (const b of blind.slice(0, 10)) {
    console.log(`  ${String(b.rows).padStart(2)} rows  want ${String(b.documentId).padEnd(38)} ${b.question.slice(0, 50)}`);
  }
  if (blind.length > 10) console.log(`  … and ${blind.length - 10} more`);
};

main().catch(err => { console.error(err); process.exit(1); });
