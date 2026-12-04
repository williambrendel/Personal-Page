/**
 * The scorer: can anything decide "retrieval answered this" better than
 * a threshold on the top score?
 *
 *   npm --prefix server run measure-scorer
 *   npm --prefix server run measure-scorer -- --refeature
 *
 * Free. Analyzer and retrieval only — no model calls, no network.
 *
 * ── Why this exists ───────────────────────────────────────────────────
 *
 * measure-stages scored stage 2 against its own contract and found the
 * ceiling: at the live floor, top1 for segments that DID find their
 * document runs p10 .705 / p50 .767 / p90 .841, and for those that did
 * NOT, p10 .000 / p50 .689 / p90 .775. The not-found p90 sits above the
 * found p50. Those ranges overlap, so no threshold on top1 separates
 * them, and the best operating point (bar .70 at floor .68) catches 64%
 * of failures at 4.7% waste largely by noticing "no rows at all" rather
 * than by judging a score.
 *
 * So the question is whether a DIFFERENT signal separates what top1
 * cannot. This measures candidate signals against that baseline.
 *
 * ── Why it re-retrieves instead of reusing baselines/floor.json ───────
 *
 * floor.json looks like the right cache — real paraphrases, scored hit
 * lists, ground-truth document — and it is wrong for this. It was built
 * for a floor sweep, where only the target document's presence and the
 * top score matter, so it was retrieved at the production row cap: 140
 * of its 346 unions stop at 12 rows with their lowest score still above
 * 0.68. Any feature over hit count, mean or concentration computed from
 * it would be computed on a clipped list and would quietly lie.
 *
 * This retrieves once at ABSOLUTE_FLOOR with a deliberately generous cap
 * (DEPTH), so the cached list is complete for any floor at or above the
 * absolute one and every feature below is honest. That costs one slower
 * build and makes the cache reusable for signals not yet thought of.
 *
 * ── The unit of decision ──────────────────────────────────────────────
 *
 * Per QUERY, not per segment. Segments are the mechanism — they route
 * work and they are where parallel search happens — but the thing being
 * decided is "does THIS QUERY need a Haiku pass", and the classification
 * metrics have to apply to the query the person actually typed. Where a
 * query splits, its segments' hits are unioned exactly as retrieve()
 * unions them, and per-segment shape is carried as features (segMax,
 * segMin, nSeg) so the scorer can still see it.
 *
 * ── Honest evaluation, because 346 rows invites fooling yourself ──────
 *
 * Every number reported is HELD OUT, under 5-fold cross-validation
 * grouped by documentId. Grouping matters more than it looks: the 346
 * paraphrases cover 52 headings, so a random split would put three
 * paraphrases of one heading in train and a fourth in test, and a model
 * could score well by memorising which documents are easy. Splitting by
 * document makes the test set headings the model never saw.
 *
 * Two baselines have to be beaten, not one:
 *
 *   always-resolve   predict "resolved" for everything. Accuracy equals
 *                    the truth rate, and it is embarrassingly hard to
 *                    beat on an unbalanced set. Any model that cannot is
 *                    worthless however good its AUC looks.
 *   top1 @ bar       the incumbent, at the bar chosen on TRAIN data in
 *                    each fold rather than the bar that flatters it.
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
import { ABSOLUTE_FLOOR, MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

import { extract, FEATURE_NAMES } from "../server/scorer-features.js";
import { fitLogistic } from "./logistic.js";
import { load, SERVER_DIR } from "./eval-dataset.js";

const CACHE = path.join(SERVER_DIR, "baselines/scorer.json");
const refeature = process.argv.includes("--refeature");

/** Deep enough that no feature is computed on a clipped list. */
const DEPTH = 60;

/** The live operating point, for the incumbent baseline. */
const FLOOR = CONFIG.RETRIEVAL.floor;

// ─────────────────────────────────────────────────────────────────────────
// Featurisation
// ─────────────────────────────────────────────────────────────────────────

const build = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store, resolver] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  const rows = [];
  const { paraphrases } = load();
  for (const it of paraphrases) {
    const a = await analyzeQuery(it.q);
    const { results, perSegmentHits } = await retrieve({
      analysis: a, store, resolver,
      searchOptions: { ...CONFIG.RETRIEVAL, floor: ABSOLUTE_FLOOR },
      maxOutputRows: DEPTH,
    });
    rows.push({
      q: it.q,
      documentId: it.documentId,
      nSeg: (a.segments ?? []).length,
      words: it.q.trim().split(/\s+/).length,
      // Complete to ABSOLUTE_FLOOR, so any floor >= it can be applied offline.
      union: results.map(r => ({ id: r.documentId, s: r.score })),
      segs: (perSegmentHits ?? []).map(hs => hs.map(h => ({ id: h.documentId, s: h.score }))),
    });
  }

  fs.writeFileSync(CACHE,
    `${JSON.stringify({ built: new Date().toISOString(), depth: DEPTH, rows }, null, 1)}\n`);
  return rows;
};

/**
 * Apply a floor and the production row cap, then featurise.
 *
 * The cap is applied here and not at retrieval because it is part of what
 * the scorer sees: serializeQueryContext hands the answer prompt up to
 * MAX_OUTPUT_ROWS rows, so features over "what the answer will get" have
 * to be computed on the capped list. Features over retrieval's own
 * confidence (depth, concentration below the cap) are computed on the
 * uncapped list and named accordingly.
 */
const featurise = (row, floor) => {
  // Exactly what the production call returns: floored, then capped.
  const above = row.union.filter(h => h.s >= floor);
  const rows = above.slice(0, MAX_OUTPUT_ROWS)
    .map(h => ({ documentId: h.id, score: h.s }));
  const segTops = row.segs.map((hs) => {
    const ok = hs.filter(h => h.s >= floor);
    return ok.length ? Math.max(...ok.map(h => h.s)) : 0;
  });

  return {
    // THE SHARED EXTRACTOR. Not a copy of it — the request path imports
    // this same function, so a feature cannot drift between the number
    // measured here and the number the server computes.
    ...extract({ rows, segTops, nSeg: row.nSeg, words: row.words }),
    // Measurement-only, never fed to the model:
    nAbove: above.length,
    y: rows.some(r => r.documentId === row.documentId) ? 1 : 0,
    group: row.documentId,
  };
};

// ─────────────────────────────────────────────────────────────────────────
// Metrics
// ─────────────────────────────────────────────────────────────────────────

/** Mann-Whitney AUC. Ties contribute 0.5, so a constant feature gives 0.5. */
const auc = (xs, ys) => {
  const pos = xs.filter((_, i) => ys[i] === 1);
  const neg = xs.filter((_, i) => ys[i] === 0);
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return wins / (pos.length * neg.length);
};

/** Accuracy of `x >= bar` against y. */
const accAt = (xs, ys, bar) => {
  let ok = 0;
  for (let i = 0; i < xs.length; i++) if ((xs[i] >= bar ? 1 : 0) === ys[i]) ok++;
  return ok / xs.length;
};

/** The bar with the best accuracy ON THIS DATA — only ever called on train. */
const bestBar = (xs, ys) => {
  const cands = [...new Set(xs)].sort((a, b) => a - b);
  let best = { bar: -Infinity, acc: -1 };
  for (const c of cands) {
    const a = accAt(xs, ys, c);
    if (a > best.acc) best = { bar: c, acc: a };
  }
  return best;
};

/** Deterministic PRNG, so a reported spread can be reproduced exactly. */
const rng = (seed) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

/**
 * Grouped folds: every row sharing a documentId lands in the same fold.
 *
 * Grouping is the whole point. 346 paraphrases cover 52 headings, so a
 * random split would leave three paraphrases of a heading in train and the
 * fourth in test, and a model could score well by memorising which
 * documents are easy rather than by judging retrieval.
 *
 * `seed` shuffles which group goes to which fold. One assignment gives one
 * number; varying it is how you find out whether that number was luck.
 */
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

// ─────────────────────────────────────────────────────────────────────────
// A small logistic regression, so a combination can be tried honestly
// ─────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────

const main = async () => {
  const cached = !refeature && fs.existsSync(CACHE)
    ? JSON.parse(fs.readFileSync(CACHE, "utf8"))
    : { rows: await build(), depth: DEPTH };
  const raw = cached.rows;

  if ((cached.depth ?? 0) < DEPTH) {
    console.log(`NOTE: cache was built at depth ${cached.depth}, want ${DEPTH}. Re-run with --refeature.\n`);
  }

  const rows = raw.map(r => featurise(r, FLOOR));
  const ys = rows.map(r => r.y);
  const truthRate = ys.reduce((t, v) => t + v, 0) / ys.length;

  console.log(`SCORER — ${rows.length} real paraphrases, floor ${FLOOR}, cap ${MAX_OUTPUT_ROWS} rows`);
  console.log(`retrieved to depth ${cached.depth ?? "?"} at ABSOLUTE_FLOOR ${ABSOLUTE_FLOOR}, so every feature is complete\n`);
  console.log(`the answering document survives into the answer's rows on ${(truthRate * 100).toFixed(1)}% of queries`);
  console.log(`so "always resolve" already scores ${(truthRate * 100).toFixed(1)}% accuracy. That is the number to beat.\n`);

  // Truncation check, stated rather than assumed.
  const clipped = raw.filter(r => {
    const above = r.union.filter(h => h.s >= FLOOR);
    return above.length === r.union.length && r.union.length >= (cached.depth ?? DEPTH);
  });
  console.log(`depth check: ${clipped.length} of ${raw.length} queries used the full retrieval depth`);
  console.log(`(if that is not ~0, raise DEPTH — features would be clipped)\n`);

  // ── Single features, held out ────────────────────────────────────────
  const FEATURES = ["top1", "margin", "margin3", "lift", "nAbove", "nKept",
    "concentration", "distinct", "nSeg", "segMax", "segMin", "words"];

  console.log("SINGLE SIGNALS — AUC on all rows, accuracy held out under grouped 5-fold CV");
  console.log("(the bar is chosen on each fold's TRAIN half, then applied to its test half)\n");
  console.log("  signal           AUC    held-out acc   vs always-resolve");
  const folds = groupFolds(rows, 5);
  const singles = [];
  for (const f of FEATURES) {
    const a = auc(rows.map(r => r[f]), ys);
    let ok = 0, n = 0;
    for (const { train, test } of folds) {
      const { bar } = bestBar(train.map(r => r[f]), train.map(r => r.y));
      for (const r of test) { if ((r[f] >= bar ? 1 : 0) === r.y) ok++; n++; }
    }
    const held = ok / n;
    singles.push({ f, auc: a, held });
    const delta = held - truthRate;
    console.log(`  ${f.padEnd(15)} ${a === null ? "  —  " : a.toFixed(3)}      ${(held * 100).toFixed(1)}%        ` +
      `${delta >= 0 ? "+" : ""}${(delta * 100).toFixed(1)} pts`);
  }

  // ── The incumbent, honestly ──────────────────────────────────────────
  console.log("\nINCUMBENT — top1 at the production-shaped bar");
  for (const bar of [0.70, 0.75, 0.80]) {
    console.log(`  bar ${bar.toFixed(2)}   accuracy ${(accAt(rows.map(r => r.top1), ys, bar) * 100).toFixed(1)}%  (on all rows, no CV — this is the bar we ship, not a learned one)`);
  }

  // ── Combinations, held out ───────────────────────────────────────────
  const COMBOS = [
    ["top1"],
    ["top1", "margin"],
    ["top1", "concentration"],
    ["top1", "margin", "concentration"],
    ["top1", "margin", "lift", "concentration", "nAbove"],
    ["top1", "margin", "margin3", "lift", "nAbove", "nKept", "concentration", "distinct", "nSeg", "segMax", "segMin"],
  ];
  console.log("\nCOMBINATIONS — logistic regression, held out under the same grouped folds\n");
  console.log("  features                                              AUC    acc     vs always");
  for (const names of COMBOS) {
    const pTest = [], yTest = [];
    for (const { train, test } of folds) {
      const { score } = fitLogistic(train, names);
      for (const r of test) { pTest.push(score(r)); yTest.push(r.y); }
    }
    const a = auc(pTest, yTest);
    // Threshold at 0.5 is the honest default; a tuned one would need its own fold.
    const held = accAt(pTest, yTest, 0.5);
    const d = held - truthRate;
    const label = names.length > 5 ? `all ${names.length}` : names.join(" + ");
    console.log(`  ${label.padEnd(52)} ${a === null ? "  —  " : a.toFixed(3)}  ${(held * 100).toFixed(1)}%   ` +
      `${d >= 0 ? "+" : ""}${(d * 100).toFixed(1)} pts`);
  }

  // ── What the scorer is for: catching failures cheaply ────────────────
  //
  // Accuracy is the wrong lens for the decision. A false "resolved" serves
  // a wrong answer; a false "escalate" costs $0.0012 of Haiku. So report
  // the two rates that actually trade against each other.
  console.log("\nWHAT IT IS FOR — a false resolve serves a bad answer, a false escalate costs $0.0012");
  console.log("so the trade is: how many failures caught, for how much needless Haiku?\n");
  const best = singles.filter(s => s.auc !== null).sort((x, y2) => y2.auc - x.auc).slice(0, 3);
  console.log(`  best single signals by AUC: ${best.map(b => `${b.f} (${b.auc.toFixed(3)})`).join(", ")}\n`);
  console.log("  signal        bar     catches failures   needless escalation");
  for (const { f } of best) {
    const vals = [...new Set(rows.map(r => r[f]))].sort((a, b) => a - b);
    const picks = [0.25, 0.5, 0.75].map(q => vals[Math.floor(q * (vals.length - 1))]);
    for (const bar of picks) {
      const neg = rows.filter(r => r.y === 0), pos = rows.filter(r => r.y === 1);
      const caught = neg.filter(r => r[f] < bar).length;
      const waste = pos.filter(r => r[f] < bar).length;
      console.log(`  ${f.padEnd(13)} ${String(bar.toFixed(3)).padStart(6)}   ` +
        `${String(caught).padStart(3)}/${neg.length} = ${((caught / neg.length) * 100).toFixed(0).padStart(3)}%        ` +
        `${String(waste).padStart(3)}/${pos.length} = ${((waste / pos.length) * 100).toFixed(0)}%`);
    }
  }

  // ── The comparison that decides whether to build a richer scorer ─────
  //
  // The all-feature model carries more AUC than top1 but no more accuracy
  // at a 0.5 threshold. AUC is a ranking measure and accuracy is a
  // thresholded one, so that gap usually means the threshold is in the
  // wrong place, not that the extra signal is noise. The way to tell is to
  // hold the cost fixed and compare the benefit: at a budget of needless
  // escalation we are willing to pay, which ranker catches more failures?
  //
  // Both sides use out-of-fold predictions, so neither has seen its test
  // rows. The budget is swept rather than picked, because picking it here
  // on this data is how a flattering number gets made.
  console.log("\nMATCHED-COST COMPARISON — out of fold, cost held equal\n");
  const oof = (names) => {
    const out = [];
    for (const { train, test } of folds) {
      const { score } = fitLogistic(train, names);
      for (const r of test) out.push({ p: score(r), y: r.y });
    }
    return out;
  };
  const rank = {
    "top1 alone": rows.map(r => ({ p: r.top1, y: r.y })),
    "all 11, logistic": oof(COMBOS[COMBOS.length - 1]),
    "5-feature logistic": oof(COMBOS[4]),
  };
  console.log("  waste budget      " + Object.keys(rank).map(k => k.padStart(20)).join(""));
  for (const budget of [0.05, 0.10, 0.20, 0.30, 0.40]) {
    const cells = [];
    for (const preds of Object.values(rank)) {
      const pos = preds.filter(d => d.y === 1).map(d => d.p).sort((a, b) => a - b);
      const neg = preds.filter(d => d.y === 0).map(d => d.p);
      // Escalate everything below `bar`. Choose the largest bar whose
      // positive-side loss stays inside the budget.
      const allow = Math.floor(budget * pos.length);
      const bar = allow > 0 ? pos[allow - 1] : -Infinity;
      const caught = neg.filter(v => v <= bar).length;
      const waste = pos.filter(v => v <= bar).length;
      cells.push(`${String(caught).padStart(3)}/${neg.length} ${((caught / neg.length) * 100).toFixed(0).padStart(3)}% (w ${((waste / pos.length) * 100).toFixed(0)}%)`.padStart(20));
    }
    console.log(`  <= ${(budget * 100).toFixed(0).padStart(2)}% needless  ${cells.join("")}`);
  }
  console.log("\n  If the richer rankers do not catch materially more failures at the same");
  console.log("  cost, the extra AUC is not worth a model in the request path.");

  // ── Is that gap real, or did one fold assignment make it? ────────────
  //
  // 52 groups split five ways is a coarse partition: a single assignment
  // can put the hard headings together and manufacture a difference. So
  // the whole comparison is repeated over different assignments and the
  // SPREAD is reported, not the mean alone. A gap worth building on has to
  // survive its own worst split, not just its average one.
  console.log("\nIS THE GAP REAL — the same comparison over 12 different group-to-fold assignments\n");
  // SERVE-SAFE features only. `nAbove` counts hits above the floor on the
  // UNCAPPED list, and the production call returns at most MAX_OUTPUT_ROWS,
  // so a model using it could not be fed at serve time without changing the
  // retrieval call. Training on a feature the server cannot compute is the
  // classic train/serve skew, so the gap is re-checked without it before
  // anything gets built on it.
  const names11 = [...FEATURE_NAMES];
  const at = (preds, budget) => {
    const pos = preds.filter(d => d.y === 1).map(d => d.p).sort((a, b) => a - b);
    const neg = preds.filter(d => d.y === 0).map(d => d.p);
    const allow = Math.floor(budget * pos.length);
    const bar = allow > 0 ? pos[allow - 1] : -Infinity;
    return neg.filter(v => v <= bar).length / neg.length;
  };
  console.log(`  serve-safe features (${names11.length}): ${names11.join(", ")}\n`);
  console.log("  budget    top1            model           gap (model - top1)");
  for (const budget of [0.10, 0.20, 0.30]) {
    const gaps = [], t1s = [], ms = [];
    for (let seed = 1; seed <= 12; seed++) {
      const fs2 = groupFolds(rows, 5, seed);
      const preds = [];
      for (const { train, test } of fs2) {
        const { score } = fitLogistic(train, names11);
        for (const r of test) preds.push({ p: score(r), y: r.y });
      }
      const t1 = at(rows.map(r => ({ p: r.top1, y: r.y })), budget);
      const mv = at(preds, budget);
      t1s.push(t1); ms.push(mv); gaps.push(mv - t1);
    }
    const stat = (v) => {
      const sorted = [...v].sort((a, b) => a - b);
      const mean = v.reduce((t, x) => t + x, 0) / v.length;
      return { mean, lo: sorted[0], hi: sorted[sorted.length - 1] };
    };
    const g = stat(gaps), a = stat(t1s), b = stat(ms);
    const pc = (x) => `${(x * 100).toFixed(0)}%`;
    console.log(`  <= ${pc(budget).padStart(3)}   ${pc(a.mean).padStart(4)}            ${pc(b.mean).padStart(4)}            ` +
      `${g.mean >= 0 ? "+" : ""}${(g.mean * 100).toFixed(0)} pts   [worst ${g.lo >= 0 ? "+" : ""}${(g.lo * 100).toFixed(0)}, best ${g.hi >= 0 ? "+" : ""}${(g.hi * 100).toFixed(0)}]`);
  }
  console.log("\n  A gap whose worst split is still clearly positive is a finding.");
  console.log("  One that straddles zero is a fold artefact and nothing more.");

  // ── The incumbent at its REAL operating point ────────────────────────
  //
  // Everything above compares rankers at matched quantiles, which is the
  // right way to compare rankers and the wrong way to decide whether to
  // replace what is running. What is running — or what anyone would reach
  // for first — is a fixed bar: top1 >= 0.70. That bar is not a quantile,
  // it is a number someone picked, and at floor 0.68 it is only 2
  // hundredths above the floor, so it can only fire on queries that
  // retrieved nothing or scraped in just above the cutoff.
  //
  // So: what does it actually buy, and what does each alternative buy at
  // THE SAME COST? Matched both ways, because matching only on cost
  // flatters whichever side has slack.
  //
  // One asymmetry stated up front: the single-feature thresholds below are
  // chosen to hit a target on this same data, which is mildly optimistic
  // for them, while the model's numbers are out of fold. That bias runs
  // IN FAVOUR of the incumbent, so a model win here is a win against a
  // handicap, not with one.
  console.log("\n\nTHE SHIPPING BAR — top1 >= 0.70, and everything else at its cost\n");

  const neg = rows.filter(r => r.y === 0), pos = rows.filter(r => r.y === 1);
  const rateOf = (preds, bar) => ({
    caught: preds.filter(d => d.y === 0 && d.p <= bar).length / neg.length,
    waste: preds.filter(d => d.y === 1 && d.p <= bar).length / pos.length,
  });
  const oofModel = () => {
    const out = [];
    for (let seed = 1; seed <= 12; seed++) {
      const per = [];
      for (const { train, test } of groupFolds(rows, 5, seed)) {
        const { score } = fitLogistic(train, names11);
        for (const r of test) per.push({ p: score(r), y: r.y });
      }
      out.push(per);
    }
    return out;
  };
  const modelRuns = oofModel();

  // top1 >= 0.70 means escalate when top1 < 0.70, i.e. bar just below it.
  const BAR = 0.70;
  const t1preds = rows.map(r => ({ p: r.top1, y: r.y }));
  const incumbent = {
    caught: neg.filter(r => r.top1 < BAR).length / neg.length,
    waste: pos.filter(r => r.top1 < BAR).length / pos.length,
  };
  const pc = (x) => `${(x * 100).toFixed(0)}%`;
  console.log(`  top1 >= ${BAR}        catches ${pc(incumbent.caught).padStart(4)} of the ${neg.length} failures,` +
    ` wastes ${pc(incumbent.waste)} of the ${pos.length} successes`);
  console.log(`  (only 2 hundredths above the floor, so it fires almost only on "retrieved nothing")\n`);

  // Direction 1: hold the COST at the incumbent's, compare what is caught.
  console.log(`  DIRECTION 1 — same cost (${pc(incumbent.waste)} needless). What does each catch?\n`);
  const atWaste = (preds, target) => {
    const p = preds.filter(d => d.y === 1).map(d => d.p).sort((a, b) => a - b);
    const allow = Math.floor(target * p.length);
    const bar = allow > 0 ? p[allow - 1] : -Infinity;
    return rateOf(preds, bar);
  };
  const line = (name, got, extra = "") =>
    console.log(`    ${name.padEnd(26)} catches ${pc(got.caught).padStart(4)}   (waste ${pc(got.waste).padStart(4)})${extra}`);
  line(`top1 >= ${BAR} (shipping)`, incumbent);
  for (const f of ["lift", "nKept", "concentration"]) {
    const got = atWaste(rows.map(r => ({ p: r[f], y: r.y })), incumbent.waste);
    // A coarse feature cannot be thresholded to an arbitrary cost: there
    // are only a handful of distinct values, so the nearest usable bar can
    // overshoot the target badly. Say so rather than let the row read as
    // "catches more for the same price".
    const overshoot = got.waste > incumbent.waste * 2;
    line(`${f} at same cost`, got, overshoot
      ? `   <- OVERSHOT: too few distinct values to hit ${pc(incumbent.waste)}`
      : "");
  }
  const m1 = modelRuns.map(pr => atWaste(pr, incumbent.waste));
  const mean = (v) => v.reduce((t, x) => t + x, 0) / v.length;
  line("model at same cost", { caught: mean(m1.map(x => x.caught)), waste: mean(m1.map(x => x.waste)) },
    `   [worst ${pc(Math.min(...m1.map(x => x.caught)))}]`);

  // Direction 2: hold what is CAUGHT at the model's 30% figure, compare cost.
  console.log(`\n  DIRECTION 2 — same benefit. To catch what the model catches at its`);
  console.log(`  30% budget, what does each have to spend?\n`);
  const target = mean(modelRuns.map(pr => atWaste(pr, 0.30).caught));
  console.log(`    target: catch ${pc(target)} of failures\n`);
  const costFor = (preds, want) => {
    const vals = [...new Set(preds.map(d => d.p))].sort((a, b) => a - b);
    for (const bar of vals) {
      const got = rateOf(preds, bar);
      if (got.caught >= want) return got;
    }
    return { caught: 1, waste: 1 };
  };
  for (const f of ["top1", "lift", "nKept", "concentration"]) {
    const got = costFor(rows.map(r => ({ p: r[f], y: r.y })), target);
    console.log(`    ${f.padEnd(26)} costs ${pc(got.waste).padStart(4)} needless  (catches ${pc(got.caught)})`);
  }
  const m2 = modelRuns.map(pr => costFor(pr, target));
  console.log(`    ${"model (out of fold)".padEnd(26)} costs ${pc(mean(m2.map(x => x.waste))).padStart(4)} needless  ` +
    `(catches ${pc(mean(m2.map(x => x.caught)))})`);

  console.log("\n  Direction 2 is the one to read. Equal benefit, and the cheaper side wins.");

  // ── Marginal value, which is what actually decides this ──────────────
  //
  // The two directions disagree, and that is the finding rather than a
  // problem with the measurement: the plain bar wins at the cheap end and
  // the model wins at the expensive end. What settles it is how much each
  // failure caught costs in needless escalation, because the first
  // failures are nearly free and the last ones are not.
  console.log("\n\nMARGINAL VALUE — failures caught per point of needless escalation\n");
  const ratio = (c, w) => (w <= 0 ? Infinity : c / w);
  const pts = [
    [`top1 >= ${BAR} (shipping)`, incumbent.caught, incumbent.waste],
    ["model @ 30% budget", target, mean(modelRuns.map(pr => atWaste(pr, 0.30).waste))],
    ["top1 scaled to match it", 0, 0],
  ];
  pts[2][1] = costFor(t1preds, target).caught;
  pts[2][2] = costFor(t1preds, target).waste;
  console.log("  operating point                caught   needless   caught per point spent");
  for (const [name, c, w] of pts) {
    const r = ratio(c, w);
    console.log(`  ${name.padEnd(28)} ${pc(c).padStart(5)}    ${pc(w).padStart(5)}      ` +
      `${Number.isFinite(r) ? r.toFixed(1) : "inf"}`);
  }
  console.log("\n  The shipping bar is the most efficient point on the curve by a wide");
  console.log("  margin: it takes the failures that announce themselves by retrieving");
  console.log("  nothing. Everything after that is bought at a much worse rate, and");
  console.log("  THAT is where the model earns its keep — not against the bar at its");
  console.log("  own operating point, but against scaling the bar up to chase the rest.");
};

main().catch(err => { console.error(err); process.exit(1); });
