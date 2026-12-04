/**
 * Fit the scorer and write the model the server loads.
 *
 *   npm --prefix server run train-scorer
 *
 * Free. Reads baselines/scorer.json (built by measure-scorer --refeature)
 * and writes baselines/scorer-model.json. No model calls, no network.
 *
 * ── What gets written, and why each part is in the file ────────────────
 *
 *   names        feature order. The runtime refuses a model whose names do
 *                not match scorer-features.js, because a reordered vector
 *                is a silently wrong prediction rather than an error.
 *   mu, sd       standardisation, from the training rows.
 *   w, b         coefficients.
 *   budgets      threshold per budget of needless escalation. The budget,
 *                not the threshold, is the thing a human should choose:
 *                "what fraction of good queries may pay an extra Haiku
 *                pass" is answerable, "is 0.63 the right cutoff" is not.
 *   heldOut      what each budget actually bought, measured out of fold.
 *                Recorded here so the numbers travel with the model and
 *                nobody has to trust a commit message.
 *
 * ── The honest part ───────────────────────────────────────────────────
 *
 * The shipped coefficients are fit on ALL 346 rows, because a model you
 * are going to deploy should use all the data. That means its thresholds
 * are in-sample, and in-sample numbers flatter. So the performance written
 * into `heldOut` comes from 5-fold cross-validation grouped by documentId,
 * which is a DIFFERENT model from the one shipped — the standard trade,
 * recorded explicitly rather than blurred.
 *
 * The 10% budget is written out too, and it should not be used: measured
 * over twelve fold assignments it is 2 points WORSE than a plain top1 bar
 * with a worst case of -12. It is kept in the file so the shape of the
 * curve is visible at the point of choosing, instead of only its good end.
 */
import fs from "node:fs";
import path from "node:path";

import CONFIG from "../config.js";

import { extract, FEATURE_NAMES } from "../server/scorer-features.js";
import { fitLogistic, predict } from "./logistic.js";
import { SERVER_DIR } from "./eval-dataset.js";

const IN = path.join(SERVER_DIR, "baselines/scorer.json");
const OUT = path.join(SERVER_DIR, "baselines/scorer-model.json");
const CAP = 12;                        // MAX_OUTPUT_ROWS, what the answer gets
const FLOOR = CONFIG.RETRIEVAL.floor;
const BUDGETS = [0.10, 0.20, 0.30];

const featurise = (row, floor) => {
  const above = row.union.filter(h => h.s >= floor);
  const rows = above.slice(0, CAP).map(h => ({ documentId: h.id, score: h.s }));
  const segTops = row.segs.map((hs) => {
    const ok = hs.filter(h => h.s >= floor);
    return ok.length ? Math.max(...ok.map(h => h.s)) : 0;
  });
  return {
    ...extract({ rows, segTops, nSeg: row.nSeg, words: row.words }),
    y: rows.some(r => r.documentId === row.documentId) ? 1 : 0,
    group: row.documentId,
  };
};

const rng = (seed) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

const groupFolds = (rows, k, seed = null) => {
  const groups = [...new Set(rows.map(r => r.group))].sort();
  if (seed !== null) {
    const rand = rng(seed);
    for (let i = groups.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [groups[i], groups[j]] = [groups[j], groups[i]];
    }
  }
  const of = new Map(groups.map((g, i) => [g, i % k]));
  return Array.from({ length: k }, (_, f) => ({
    train: rows.filter(r => of.get(r.group) !== f),
    test: rows.filter(r => of.get(r.group) === f),
  }));
};

/** Threshold such that at most `budget` of positives fall at or below it. */
const thresholdFor = (preds, budget) => {
  const pos = preds.filter(d => d.y === 1).map(d => d.p).sort((a, b) => a - b);
  const allow = Math.floor(budget * pos.length);
  return allow > 0 ? pos[allow - 1] : -Infinity;
};

const rates = (preds, thr) => {
  const pos = preds.filter(d => d.y === 1), neg = preds.filter(d => d.y === 0);
  return {
    caught: neg.filter(d => d.p <= thr).length / (neg.length || 1),
    waste: pos.filter(d => d.p <= thr).length / (pos.length || 1),
  };
};

const main = async () => {
  if (!fs.existsSync(IN)) {
    throw new Error(`No ${IN} — run: npm --prefix server run measure-scorer -- --refeature`);
  }
  const cache = JSON.parse(fs.readFileSync(IN, "utf8"));
  const rows = cache.rows.map(r => featurise(r, FLOOR));
  const n = rows.length;
  const pos = rows.filter(r => r.y === 1).length;

  console.log(`training on ${n} real paraphrases at floor ${FLOOR}`);
  console.log(`${pos} resolved / ${n - pos} not — "always resolve" scores ${((pos / n) * 100).toFixed(1)}%\n`);

  // ── Held-out behaviour, averaged over fold assignments ───────────────
  //
  // One assignment of 52 document groups into 5 folds is coarse enough
  // that a single split can invent a difference, so this averages twelve.
  const heldOut = {};
  for (const budget of BUDGETS) {
    const caught = [], waste = [], base = [];
    for (let seed = 1; seed <= 12; seed++) {
      const preds = [];
      for (const { train, test } of groupFolds(rows, 5, seed)) {
        const { score } = fitLogistic(train, FEATURE_NAMES);
        for (const r of test) preds.push({ p: score(r), y: r.y });
      }
      const thr = thresholdFor(preds, budget);
      const got = rates(preds, thr);
      caught.push(got.caught); waste.push(got.waste);

      // The incumbent at the same cost, for the comparison that matters.
      const t1 = rows.map(r => ({ p: r.top1, y: r.y }));
      base.push(rates(t1, thresholdFor(t1, budget)).caught);
    }
    const mean = (v) => v.reduce((t, x) => t + x, 0) / v.length;
    const lo = (v) => Math.min(...v), hi = (v) => Math.max(...v);
    heldOut[budget] = {
      caught: +mean(caught).toFixed(4),
      waste: +mean(waste).toFixed(4),
      top1Caught: +mean(base).toFixed(4),
      gap: +(mean(caught) - mean(base)).toFixed(4),
      gapWorst: +lo(caught.map((c, i) => c - base[i])).toFixed(4),
      gapBest: +hi(caught.map((c, i) => c - base[i])).toFixed(4),
    };
  }

  console.log("HELD OUT — grouped 5-fold, averaged over 12 fold assignments\n");
  console.log("  budget   failures caught   needless   top1 at same cost   gap");
  for (const b of BUDGETS) {
    const h = heldOut[b];
    const p = (x) => `${(x * 100).toFixed(0)}%`;
    console.log(`  <= ${p(b).padStart(3)}        ${p(h.caught).padStart(4)}          ${p(h.waste).padStart(4)}` +
      `            ${p(h.top1Caught).padStart(4)}        ` +
      `${h.gap >= 0 ? "+" : ""}${(h.gap * 100).toFixed(0)} pts [${(h.gapWorst * 100).toFixed(0)}, +${(h.gapBest * 100).toFixed(0)}]`);
  }

  // ── The shipped model: all rows ──────────────────────────────────────
  const { model } = fitLogistic(rows, FEATURE_NAMES);
  const inSample = rows.map(r => ({ p: predict(model, r), y: r.y }));
  const budgets = {};
  for (const b of BUDGETS) budgets[b] = +thresholdFor(inSample, b).toFixed(6);

  console.log("\nCOEFFICIENTS (standardised, so magnitude is comparable)\n");
  const order = FEATURE_NAMES
    .map((nm, i) => ({ nm, w: model.w[i] }))
    .sort((a, b) => Math.abs(b.w) - Math.abs(a.w));
  for (const { nm, w } of order) {
    const bar = "#".repeat(Math.min(28, Math.round(Math.abs(w) * 14)));
    console.log(`  ${nm.padEnd(15)} ${w >= 0 ? "+" : "-"}${Math.abs(w).toFixed(3)}  ${bar}`);
  }
  console.log("\n  Positive weight pushes toward RESOLVED. A feature near zero is");
  console.log("  carried by the others and is not doing work on its own.");

  const out = {
    built: new Date().toISOString(),
    floor: FLOOR, cap: CAP, rows: n, positives: pos,
    trainedOn: "346 Haiku paraphrases of corpus headings (baselines/paraphrases.json)",
    decision: "p <= threshold means ESCALATE (retrieval probably missed)",
    warning: "Fit to THIS corpus. Re-run after the corpus or the floor changes.",
    budgets, heldOut,
    ...model,
  };
  fs.writeFileSync(OUT, `${JSON.stringify(out, null, 1)}\n`);
  console.log(`\nwrote ${path.relative(SERVER_DIR, OUT)} — thresholds ${JSON.stringify(budgets)}`);
};

main().catch(err => { console.error(err); process.exit(1); });
