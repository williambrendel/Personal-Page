/**
 * @file scorer.js
 * @description Stage 2: did retrieval probably answer this, or should a
 * Haiku pass have a go at the query first?
 *
 * One decision, per QUERY, from what retrieval already returned. No model
 * call, no network — eleven multiply-adds over a logistic regression whose
 * coefficients live in baselines/scorer-model.json. Cheap enough to sit in
 * the request path without thinking about it.
 *
 * ── What it replaces, and why ─────────────────────────────────────────
 *
 * The production triage gate is HIRING, a regex over the query. Measured
 * against whether retrieval actually found the answering document, it
 * performs at chance: lift 0.96x. It is not a bad gate for hiring
 * questions — it is a fine gate for hiring questions — it simply does not
 * predict the thing the escalation decision depends on.
 *
 * ── What it is worth, measured ────────────────────────────────────────
 *
 * On 346 Haiku paraphrases of this corpus's own headings, held out under
 * 5-fold cross-validation grouped by documentId and averaged over twelve
 * fold assignments. "Caught" is the share of queries where retrieval
 * missed that this escalates; "needless" is the share of queries where
 * retrieval succeeded that it escalates anyway.
 *
 *   budget   caught   needless   a plain top1 bar at the same cost
 *   <= 10%     47%      10%        49%   WORSE than top1. Do not use.
 *   <= 20%     61%      20%        54%   +6 pts, worst split -1. Marginal.
 *   <= 30%     71%      30%        56%   +14 pts, worst split +10. Real.
 *
 * So this earns its place at the 30% budget and nowhere else. Below that a
 * single threshold on the top score does the same job for none of the
 * complexity, and the honest thing is to use that instead.
 *
 * ── Measured against the bar you would actually reach for ─────────────
 *
 * The table above compares rankers at matched quantiles, which decides
 * which ranker is better and does NOT decide whether to replace what is
 * running. What anyone would reach for first is a fixed bar, top1 >= 0.70,
 * and at floor 0.68 that sits two hundredths above the cutoff — so it
 * fires almost only on queries that retrieved nothing at all.
 *
 * That bar is extremely good value, and better than this model at its own
 * operating point:
 *
 *   same cost (3% needless)        caught
 *     top1 >= 0.70                   35%
 *     this model                      25%   <- WORSE than the plain bar
 *
 *   same benefit (71% caught)      needless
 *     top1 scaled up to reach it      42%
 *     lift scaled up to reach it      39%
 *     this model                      29%   <- 13 points cheaper
 *
 * Read as value per unit spent:
 *
 *   top1 >= 0.70              35% caught /  3% =  10.6 per point
 *   this model @ 30%          71% caught / 30% =   2.4 per point
 *   top1 scaled to match      71% caught / 42% =   1.7 per point
 *
 * The bar takes the failures that announce themselves, and they are nearly
 * free. Everything after that is bought at a much worse rate.
 *
 * ── Which made the bar look better than it is ─────────────────────────
 *
 * All of the above costs a needless escalation at $0.0012 and a round
 * trip. That was wrong, and it is the sort of wrong that inverts a
 * recommendation. measure-retry.js put the actual retry through 103 misses
 * and 80 working queries and found that replacing the original rows with
 * the rewrite's BREAKS 36% of the queries that already worked. A false
 * escalation does not waste a tenth of a cent, it rolls dice on an answer
 * that was fine.
 *
 * At that harm rate the gate's PRECISION is what matters, not its recall,
 * and the cheap bar wins on precision (83% vs 50%) however much less it
 * catches. Net over all 346 queries: bar +15, this model at 30% only +8.
 *
 * ── And then the harm turned out to be self-inflicted ─────────────────
 *
 * There was no reason to throw the original rows away. The answer prompt
 * takes a fixed number of rows and does not care where they came from, so
 * the original and the rewrite can compete for the same slots on score.
 * Same rewrite, merged instead of substituted:
 *
 *   strategy   recovers   breaks
 *   replace      47.6%     36.3%
 *   merge        45.6%     13.8%     <- harm down 62%, recovery down 2 pts
 *
 * which moves every conclusion again. Net queries fixed out of 346:
 *
 *   gate                     replace   merge
 *   no gate at all             -39      +14
 *   top1 >= 0.70               +15      +15
 *   this model @ 20%           +12      +22
 *   this model @ 30%            +8      +23   <- best
 *
 * So: WITH MERGING, this model earns its place and the cheap bar does not
 * — the bar is worth about as much as having no gate at all (+15 vs +14),
 * while the model adds nine queries on top. Without merging, the reverse.
 *
 * The merge is therefore a precondition, not an optimisation. Wiring this
 * model behind a retry that still substitutes rows would take +23 down to
 * +8, which is worse than the one-line bar it replaced. That is why
 * `budget` has no default: the operating point is only safe to choose
 * once you know how the retry uses what it gets.
 *
 * ── The cost is latency, not money ────────────────────────────────────
 *
 * A needless escalation costs about $0.0012 of Haiku, which is nothing,
 * and one extra model round-trip before retrieval, which is not: answers
 * already run to 18.5s. At the 30% budget that is three in ten good
 * queries paying it. Whether that trade is right is a product decision
 * about this page, not something this file should assume, so the budget is
 * a parameter with no default that silently picks for you.
 *
 * ── Where the predictive power actually comes from ────────────────────
 *
 * Standardised coefficients, largest first:
 *
 *   nKept         +1.18   how many rows survived the floor
 *   concentration +0.99   do the kept rows agree on one document
 *   lift          +0.75   is the best hit clearly above the field
 *   nSeg          -0.50
 *   distinct      -0.43
 *   margin        -0.42
 *   top1          +0.29   the incumbent signal, fourth-tier here
 *
 * That ordering is the finding. "How much survived and did it agree" beats
 * "how high did the best one score", which is why a threshold on top1
 * plateaus however it is tuned: the overlap it cannot resolve (found p50
 * 0.767 vs not-found p90 0.775) is resolved by a different question.
 *
 * ── When this model goes stale ────────────────────────────────────────
 *
 * It is fit to THIS corpus at THIS floor. Both appear in the model file
 * and `create()` refuses a model whose floor no longer matches the running
 * config, because a floor change moves every feature it was trained on.
 * Re-run `npm run measure-scorer -- --refeature && npm run train-scorer`
 * after changing the corpus or the floor.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { extract, FEATURE_NAMES, segTopsOf } from "./scorer-features.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODEL_PATH = path.join(HERE, "../baselines/scorer-model.json");

/** Budgets the model was measured at. Anything else has no numbers behind it. */
export const BUDGETS = Object.freeze([0.1, 0.2, 0.3]);

/** The only budget whose advantage over a plain top1 bar survived its worst split. */
export const RECOMMENDED_BUDGET = 0.3;

const predict = (model, feats) => {
  let z = model.b;
  for (let j = 0; j < model.names.length; j++) {
    const n = model.names[j];
    z += (((feats[n] ?? 0) - model.mu[n]) / model.sd[n]) * model.w[j];
  }
  return 1 / (1 + Math.exp(-z));
};

/**
 * Load the model and return a scorer.
 *
 * Validates rather than trusts, because every failure mode here is silent:
 * a reordered feature list, a model trained at a different floor, or a
 * budget nobody measured all produce confident numbers that mean nothing.
 *
 * @param {object} o
 * @param {number} o.floor  the running retrieval floor, to check against.
 * @param {number} o.budget  share of successful queries that may escalate
 *   needlessly. Required — see the header on why there is no default.
 * @param {string} [o.modelPath]
 */
export const create = ({ floor, budget, modelPath = MODEL_PATH } = {}) => {
  if (!fs.existsSync(modelPath)) {
    throw new Error(
      `scorer: no model at ${modelPath}. Run: ` +
      "npm --prefix server run measure-scorer -- --refeature && npm --prefix server run train-scorer");
  }
  const model = JSON.parse(fs.readFileSync(modelPath, "utf8"));

  // Feature identity. A model whose vector order differs from the
  // extractor's is not an error at runtime, it is a wrong answer, so it
  // has to be an error here.
  const want = [...FEATURE_NAMES].join(",");
  const got = (model.names ?? []).join(",");
  if (want !== got) {
    throw new Error(
      `scorer: model features do not match scorer-features.js.\n  model:     ${got}\n  extractor: ${want}\n` +
      "Re-run train-scorer after changing FEATURE_NAMES.");
  }

  if (typeof floor === "number" && typeof model.floor === "number"
      && Math.abs(model.floor - floor) > 1e-9) {
    throw new Error(
      `scorer: model was trained at floor ${model.floor}, config runs at ${floor}. ` +
      "Every feature shifts with the floor. Re-run measure-scorer --refeature and train-scorer.");
  }

  const key = String(budget);
  if (!(key in (model.budgets ?? {}))) {
    throw new Error(
      `scorer: budget ${budget} was never measured. Available: ` +
      `${Object.keys(model.budgets ?? {}).join(", ")}. ` +
      `${RECOMMENDED_BUDGET} is the one that beats a plain top1 bar.`);
  }
  const threshold = model.budgets[key];

  /**
   * @param {object} o
   * @param {{documentId: string, score: number}[]} o.rows  what the answer
   *   will get: `results` from retrieve(), already floored and capped.
   * @param {Array<Array<{documentId: string, score: number}>>} [o.perSegmentHits]
   * @param {number} [o.nSeg]
   * @param {string} [o.query]  the person's query, for its word count.
   * @returns {{escalate: boolean, p: number, threshold: number, features: object}}
   */
  const decide = ({ rows = [], perSegmentHits = [], nSeg, query = "" } = {}) => {
    const features = extract({
      rows,
      segTops: segTopsOf(perSegmentHits, model.floor),
      nSeg: nSeg ?? (perSegmentHits.length || 1),
      words: query.trim() ? query.trim().split(/\s+/).length : 0,
    });
    const p = predict(model, features);
    return { escalate: p <= threshold, p, threshold, features };
  };

  return {
    decide, threshold, budget,
    /** Provenance, so a caller can log what decided and on what evidence. */
    model: Object.freeze({
      built: model.built, floor: model.floor, rows: model.rows,
      trainedOn: model.trainedOn, heldOut: model.heldOut?.[key] ?? null,
    }),
  };
};

export default create;
