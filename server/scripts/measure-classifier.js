/**
 * "Does this question need a Haiku first pass?" as one combined classifier.
 *
 *   npm --prefix server run measure-classifier
 *   npm --prefix server run measure-classifier -- --refeature   recompute cache
 *
 * Free after the first run: features are cached in baselines/features.json.
 * No model calls here — every feature comes from the embedding stack and
 * the retrieval this request would run anyway.
 *
 * ── Classes ─────────────────────────────────────────────────────────────
 *
 *   POSITIVE  needs a Haiku first pass. Objective label: the corpus
 *             answers the question (we know its `documentId`) and
 *             retrieval as typed does NOT put that document in the four
 *             sections the answer receives.
 *   NEGATIVE  does not need one. Retrieval as typed already finds it, or
 *             the question is off-domain and belongs on the fallback path
 *             where there is nothing to reformulate.
 *
 * Questions are VISITOR-PHRASED, not the corpus's own headings — two
 * paraphrases of each section, generated without the model seeing the
 * section text (`npm run make-paraphrases`). On the headings themselves
 * retrieval scores 97% and every classifier looks superb; on visitor
 * phrasing it scores 49%, which is the problem actually worth solving.
 *
 * ── Why single signals are not enough ───────────────────────────────────
 *
 * Row count alone: F1 0.58. Top score alone: F1 0.69. Both leave a large
 * blind spot of questions that return a dozen strong-looking rows, none of
 * them the right document. So this fits all the signals together —
 * heuristics about the question's shape, the Xenova classifier's own
 * label and confidence, and the retrieval scores — and reports what the
 * combination buys over the best single rule.
 *
 * ── Why the metrics are cross-validated ─────────────────────────────────
 *
 * A model scored on the rows it was fitted to will flatter itself. Five
 * folds, deterministic split, every row predicted by a model that never
 * saw it. The single-rule baselines need no fitting and are scored on the
 * same rows for a fair comparison.
 *
 * ── Why F1 is not the objective ─────────────────────────────────────────
 *
 * The two errors do not cost the same. measure-rewrite.js measured both on
 * 50 + 50 visitor-phrased questions with known targets:
 *
 *   rewriting a question retrieval MISSED recovers it    32% of the time
 *   rewriting a question retrieval GOT RIGHT breaks it   50% of the time
 *
 * A false positive is likelier to destroy a working answer than a true
 * positive is to repair a broken one, so recall bought with precision is a
 * bad trade. Net questions improved = TP x 0.32 − FP x 0.50, reported per
 * operating point alongside the usual rates.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import CONFIG from "../config.js";

import { ready as runtimeReady } from "@williambrendel/llms/src/xenova/env.js";
import VectorStore from "@williambrendel/llms/src/VectorStore/index.js";
import SectionResolver from "@williambrendel/llms/src/actions/query/SectionResolver.js";
import buildAnalyze from "@williambrendel/llms/src/xenova/buildAnalyzeQuery/index.js";
import prewarm from "@williambrendel/llms/src/xenova/prewarm.js";
import { retrieve } from "@williambrendel/llms/src/actions/query/index.js";
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

import { load, PRODUCTION, OFF_DOMAIN, SERVER_DIR } from "./eval-dataset.js";

const CACHE = path.join(SERVER_DIR, "baselines/features.json");
const refeature = process.argv.includes("--refeature");

/** Measured by measure-rewrite.js; see the header. */
const RECOVER = 0.32;
const BREAK = 0.50;

const FEATURES = [
  "rows", "top1", "mean4", "gap", "onDomain", "maxConf",
  "segments", "words", "hasUrl", "hasEntity",
];

const featurise = (q, analysis, results) => {
  const top = results.slice(0, 4);
  const labels = (analysis.segments ?? []).map(s => s.classification?.label);
  const confs = (analysis.segments ?? []).map(s => s.classification?.confidence ?? 0);
  return {
    rows: results.length,
    top1: results[0]?.score ?? 0,
    mean4: top.length ? top.reduce((a, r) => a + r.score, 0) / top.length : 0,
    gap: top.length === 4 ? top[0].score - top[3].score : (results[0]?.score ?? 0),
    onDomain: labels.some(l => l && l !== "CONVERSATIONAL" && l !== "GREETING") ? 1 : 0,
    maxConf: confs.length ? Math.max(...confs) : 0,
    segments: (analysis.segments ?? []).length,
    words: q.trim().split(/\s+/).length,
    hasUrl: /https?:\/\//i.test(q) ? 1 : 0,
    // A capitalised word that is not the first — a company or product name.
    hasEntity: /\b[A-Z][a-z]{2,}/.test(q.replace(/^\W*\w+\s*/, "")) ? 1 : 0,
  };
};

// ── logistic regression, standardised, plain gradient descent ───────────
const fit = (rows, ys, iters = 3000, lr = 0.1) => {
  const n = FEATURES.length;
  const mean = FEATURES.map((f, j) => rows.reduce((a, r) => a + r[j], 0) / rows.length);
  const sd = FEATURES.map((f, j) => {
    const m = mean[j];
    const v = rows.reduce((a, r) => a + (r[j] - m) ** 2, 0) / rows.length;
    return Math.sqrt(v) || 1;
  });
  const X = rows.map(r => r.map((v, j) => (v - mean[j]) / sd[j]));
  const w = new Array(n).fill(0);
  let b = 0;
  for (let it = 0; it < iters; it++) {
    const gw = new Array(n).fill(0);
    let gb = 0;
    for (let i = 0; i < X.length; i++) {
      let z = b;
      for (let j = 0; j < n; j++) z += w[j] * X[i][j];
      const p = 1 / (1 + Math.exp(-z));
      const e = p - ys[i];
      for (let j = 0; j < n; j++) gw[j] += e * X[i][j];
      gb += e;
    }
    for (let j = 0; j < n; j++) w[j] -= (lr * gw[j]) / X.length;
    b -= (lr * gb) / X.length;
  }
  return { w, b, mean, sd };
};

const predict = (model, row) => {
  let z = model.b;
  for (let j = 0; j < FEATURES.length; j++) {
    z += model.w[j] * ((row[j] - model.mean[j]) / model.sd[j]);
  }
  return 1 / (1 + Math.exp(-z));
};

const report = (name, flags, truths) => {
  let TP = 0, FP = 0, TN = 0, FN = 0;
  for (let i = 0; i < flags.length; i++) {
    const yes = flags[i], want = truths[i] === 1;
    if (yes && want) TP++; else if (yes && !want) FP++;
    else if (!yes && !want) TN++; else FN++;
  }
  const prec = TP + FP ? TP / (TP + FP) : 0;
  const rec = TP + FN ? TP / (TP + FN) : 0;      // TPR / sensitivity
  const fpr = FP + TN ? FP / (FP + TN) : 0;
  const fnr = TP + FN ? FN / (TP + FN) : 0;
  const spec = FP + TN ? TN / (FP + TN) : 0;
  const npv = TN + FN ? TN / (TN + FN) : 0;
  const f1 = prec + rec ? (2 * prec * rec) / (prec + rec) : 0;
  const acc = (TP + TN) / flags.length;
  const net = TP * RECOVER - FP * BREAK;
  return { name, TP, FP, TN, FN, prec, rec, fpr, fnr, spec, npv, f1, acc, net };
};

const line = (r) =>
  `  ${r.name.padEnd(26)} ${String(r.TP).padStart(4)} ${String(r.FP).padStart(4)} ` +
  `${String(r.TN).padStart(4)} ${String(r.FN).padStart(4)}  ` +
  `${r.prec.toFixed(3)} ${r.rec.toFixed(3)} ${r.fpr.toFixed(3)} ${r.fnr.toFixed(3)} ` +
  `${r.spec.toFixed(3)} ${r.npv.toFixed(3)} ${r.f1.toFixed(3)} ${r.acc.toFixed(3)}  ` +
  `${r.net >= 0 ? "+" : ""}${r.net.toFixed(1)}`;

const HEAD =
  "  classifier                   TP   FP   TN   FN   " +
  "prec  recall  FPR   FNR   spec   NPV    F1    acc    net";

const buildFeatures = async () => {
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
    return { f: featurise(q, analysis, results), top: results.slice(0, 4).map(r => r.documentId) };
  };

  const { paraphrases } = load();
  const out = [];
  for (const it of paraphrases) {
    const { f, top } = await probe(it.q);
    out.push({ q: it.q, set: "paraphrases", y: top.includes(it.documentId) ? 0 : 1, f });
  }
  for (const q of OFF_DOMAIN) {
    const { f } = await probe(q);
    out.push({ q, set: "off-domain", y: 0, f });
  }
  for (const { truth, q } of PRODUCTION) {
    const { f } = await probe(q);
    out.push({ q, set: "production", y: truth === "HAIKU" ? 1 : 0, f });
  }
  fs.writeFileSync(CACHE, `${JSON.stringify({ built: new Date().toISOString(), rows: out }, null, 1)}\n`);
  return out;
};

const main = async () => {
  const data = !refeature && fs.existsSync(CACHE)
    ? JSON.parse(fs.readFileSync(CACHE, "utf8")).rows
    : await buildFeatures();

  const X = data.map(d => FEATURES.map(k => d.f[k]));
  const y = data.map(d => d.y);
  const pos = y.filter(v => v === 1).length;

  console.log(`${data.length} labelled questions — ${pos} POSITIVE (needs Haiku), ` +
              `${data.length - pos} NEGATIVE`);
  console.log(`base rate ${((pos / data.length) * 100).toFixed(1)}% positive\n`);
  console.log(HEAD);
  console.log("  " + "-".repeat(108));

  // Single-signal baselines, no fitting.
  const rules = {
    "rows == 0 & on-domain": d => d.f.rows < 1 && d.f.onDomain === 1,
    "rows < 3 & on-domain": d => d.f.rows < 3 && d.f.onDomain === 1,
    "top1 < 0.75 & on-domain": d => d.f.top1 < 0.75 && d.f.onDomain === 1,
    "top1 < 0.80 & on-domain": d => d.f.top1 < 0.80 && d.f.onDomain === 1,
    "always (no gate)": () => true,
    "never (today)": () => false,
  };
  const results = [];
  for (const [name, fn] of Object.entries(rules)) {
    results.push(report(name, data.map(fn), y));
  }

  // Combined model, 5-fold cross-validated so nothing is scored by a
  // model that saw it.
  const K = 5;
  const order = data.map((_, i) => i).sort((a, b) => ((a * 2654435761) % 1000) - ((b * 2654435761) % 1000));
  const probs = new Array(data.length).fill(0);
  for (let k = 0; k < K; k++) {
    const test = new Set(order.filter((_, i) => i % K === k));
    const trI = order.filter(i => !test.has(i));
    const model = fit(trI.map(i => X[i]), trI.map(i => y[i]));
    for (const i of test) probs[i] = predict(model, X[i]);
  }
  for (const t of [0.5, 0.6, 0.7, 0.8]) {
    results.push(report(`combined (p>${t})`, probs.map(p => p > t), y));
  }

  for (const r of results) console.log(line(r));

  const best = results.reduce((a, b) => (b.net > a.net ? b : a));
  console.log(`\nBest net value: ${best.name}  (+${best.net.toFixed(1)} questions improved, ` +
              `precision ${best.prec.toFixed(3)}, recall ${best.rec.toFixed(3)})`);

  // Which signals the fitted model actually leans on.
  const full = fit(X, y);
  const weights = FEATURES.map((f, j) => [f, full.w[j]]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  console.log("\nstandardised weights (combined model, fitted on all rows):");
  for (const [f, w] of weights) console.log(`  ${f.padEnd(10)} ${w >= 0 ? "+" : ""}${w.toFixed(3)}`);
};

main().catch(err => { console.error(err); process.exit(1); });
