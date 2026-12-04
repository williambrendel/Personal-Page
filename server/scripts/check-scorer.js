/**
 * The scorer's guard rails.
 *
 *   node scripts/check-scorer.js        (part of `npm test`)
 *
 * Free and offline. No model calls, no network, no retrieval.
 *
 * ── What this is actually protecting ──────────────────────────────────
 *
 * Every way the scorer can break is silent. It cannot throw on a wrong
 * answer, because every input is a plausible number and every output is a
 * probability. The four failures worth a test:
 *
 *   1. TRAIN/SERVE SKEW. Training reads cached hits as {id, s}; the
 *      request path gets {documentId, score} from retrieve(). If those two
 *      shapes do not produce identical features, the model is fed vectors
 *      it never learned on and simply performs worse in production than in
 *      the harness, with nothing in any log to say so. This is the test
 *      that matters; the rest are hygiene.
 *   2. FEATURE DRIFT. Adding a feature to scorer-features.js without
 *      retraining leaves stored coefficients aligned to the wrong columns.
 *      Predictions stay in [0,1] and look fine.
 *   3. A STALE FLOOR. Every feature shifts when the retrieval floor moves,
 *      so a model trained at one floor and served at another is measuring
 *      something else.
 *   4. AN UNMEASURED BUDGET. A threshold nobody measured has no numbers
 *      behind it, and the 10% budget specifically is WORSE than a plain
 *      top1 bar, so the file must keep saying so.
 */
import fs from "node:fs";
import path from "node:path";

import CONFIG from "../config.js";

import { extract, FEATURE_NAMES, segTopsOf } from "../server/scorer-features.js";
import { create, RECOMMENDED_BUDGET, BUDGETS } from "../server/scorer.js";
import { predict } from "./logistic.js";
import { SERVER_DIR } from "./eval-dataset.js";

const MODEL = path.join(SERVER_DIR, "baselines/scorer-model.json");
const CACHE = path.join(SERVER_DIR, "baselines/scorer.json");
const CAP = 12;

let failures = 0;
const ok = (cond, what) => {
  console.log(`  ${cond ? "ok  " : "FAIL"}  ${what}`);
  if (!cond) failures++;
};
const throws = (fn, re, what) => {
  try { fn(); ok(false, `${what} — did not throw`); }
  catch (e) { ok(re.test(e.message), `${what}${re.test(e.message) ? "" : ` — wrong message: ${e.message}`}`); }
};

const main = () => {
  if (!fs.existsSync(MODEL)) {
    console.log("scorer: no model — skipping (run train-scorer to enable this check)");
    return;
  }
  const model = JSON.parse(fs.readFileSync(MODEL, "utf8"));
  const floor = CONFIG.RETRIEVAL.floor;

  console.log(`scorer model built ${model.built}, floor ${model.floor}, ${model.rows} rows\n`);

  console.log("identity");
  ok(model.names.join(",") === [...FEATURE_NAMES].join(","),
    "model feature order matches scorer-features.js");
  ok(Math.abs(model.floor - floor) < 1e-9,
    `model floor ${model.floor} matches running config ${floor}`);
  ok(model.w.length === FEATURE_NAMES.length, "one coefficient per feature");
  ok(model.w.every(Number.isFinite) && Number.isFinite(model.b),
    "coefficients are finite (a diverged fit writes NaN)");

  console.log("\nrefusals");
  throws(() => create({ floor, budget: 0.07 }), /never measured/,
    "an unmeasured budget is refused");
  throws(() => create({ floor: floor + 0.05, budget: RECOMMENDED_BUDGET }), /trained at floor/,
    "a model trained at a different floor is refused");
  throws(() => create({ floor, budget: RECOMMENDED_BUDGET, modelPath: "/nonexistent.json" }),
    /no model at/, "a missing model file is refused with the command to fix it");

  const scorer = create({ floor, budget: RECOMMENDED_BUDGET });
  console.log("\nthe decision");
  ok(scorer.threshold === model.budgets[String(RECOMMENDED_BUDGET)],
    `threshold ${scorer.threshold} comes from the model file`);

  // Empty retrieval is the clearest possible miss: nothing survived the
  // floor, so there is nothing for the answer to stand on.
  const empty = scorer.decide({ rows: [], perSegmentHits: [], query: "anything at all" });
  ok(empty.escalate, "a query that retrieved nothing escalates");
  ok(empty.p >= 0 && empty.p <= 1, "p is a probability");

  // ── The one that matters: train/serve agreement ─────────────────────
  if (!fs.existsSync(CACHE)) {
    console.log("\ntrain/serve agreement\n  SKIP — no baselines/scorer.json (run measure-scorer --refeature)");
  } else {
    console.log("\ntrain/serve agreement");
    const rows = JSON.parse(fs.readFileSync(CACHE, "utf8")).rows;
    let worstFeat = 0, worstP = 0, checked = 0;
    for (const row of rows) {
      const above = row.union.filter(h => h.s >= floor);
      const kept = above.slice(0, CAP);

      // TRAINING shape: {id, s}, features built the way train-scorer does.
      const trainFeats = extract({
        rows: kept.map(h => ({ documentId: h.id, score: h.s })),
        segTops: row.segs.map((hs) => {
          const o = hs.filter(h => h.s >= floor);
          return o.length ? Math.max(...o.map(h => h.s)) : 0;
        }),
        nSeg: row.nSeg, words: row.words,
      });

      // SERVE shape: exactly what retrieve() returns, through the public API.
      const served = scorer.decide({
        rows: kept.map(h => ({ documentId: h.id, score: h.s })),
        perSegmentHits: row.segs.map(hs => hs.map(h => ({ documentId: h.id, score: h.s }))),
        nSeg: row.nSeg,
        query: row.q,
      });

      for (const n of FEATURE_NAMES) {
        worstFeat = Math.max(worstFeat, Math.abs((trainFeats[n] ?? 0) - (served.features[n] ?? 0)));
      }
      worstP = Math.max(worstP, Math.abs(predict(model, trainFeats) - served.p));
      checked++;
    }
    ok(worstFeat < 1e-12,
      `features identical across all ${checked} cached queries (worst delta ${worstFeat.toExponential(1)})`);
    ok(worstP < 1e-12,
      `predictions identical (worst delta ${worstP.toExponential(1)})`);

    // In-sample waste should land on the budget it was derived from.
    const feats = rows.map((row) => {
      const kept = row.union.filter(h => h.s >= floor).slice(0, CAP);
      return {
        d: scorer.decide({
          rows: kept.map(h => ({ documentId: h.id, score: h.s })),
          perSegmentHits: row.segs.map(hs => hs.map(h => ({ documentId: h.id, score: h.s }))),
          nSeg: row.nSeg, query: row.q,
        }),
        y: kept.some(h => h.id === row.documentId) ? 1 : 0,
      };
    });
    const pos = feats.filter(f => f.y === 1);
    const waste = pos.filter(f => f.d.escalate).length / pos.length;
    ok(Math.abs(waste - RECOMMENDED_BUDGET) <= 0.02,
      `in-sample needless escalation ${(waste * 100).toFixed(1)}% lands on the ${RECOMMENDED_BUDGET * 100}% budget`);
  }

  console.log("\nthe numbers travel with the model");
  for (const b of BUDGETS) {
    ok(model.heldOut?.[String(b)] != null, `held-out rates recorded for the ${b * 100}% budget`);
  }
  const h10 = model.heldOut?.["0.1"], h30 = model.heldOut?.["0.3"];
  ok(h10 && h10.gap < 0,
    `the 10% budget is still recorded as WORSE than top1 (${(h10.gap * 100).toFixed(0)} pts) — ` +
    "if this flips, update scorer.js's header, do not just delete the test");
  ok(h30 && h30.gapWorst > 0.05,
    `the ${RECOMMENDED_BUDGET * 100}% budget still beats top1 on its WORST fold split ` +
    `(+${(h30.gapWorst * 100).toFixed(0)} pts)`);

  console.log("");
  if (failures) {
    console.log(`${failures} scorer check(s) failed.`);
    process.exit(1);
  }
  console.log("scorer: all checks pass.");
};

main();
