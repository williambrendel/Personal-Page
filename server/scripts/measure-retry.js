/**
 * Is the retry's SUCCESS predictable, or do you just retry everything?
 *
 *   npm --prefix server run measure-retry
 *
 * COSTS MONEY — one Haiku call per query, ~180 queries, about $0.22. The
 * result is cached per query in baselines/retry.json and the cache is
 * written after every call, so an interrupted run resumes instead of
 * paying twice.
 *
 * ── The question, and why it replaced a different plan ────────────────
 *
 * The cascade this work started from had stages after the scorer that
 * diagnose WHY a segment confused retrieval — a product name, a company
 * URL, an action like "find me the top 3 X". Those were examples, not an
 * enumeration, and a detector per cause does not scale: the list has no
 * end, and each new detector is a thing to measure and maintain.
 *
 * Two findings from the scorer say the diagnosis may not be needed at all.
 * First, the signals that actually predicted retrieval failure are
 * cause-agnostic — "how many rows survived" and "did they agree on one
 * document" beat the top score, and neither asks why. Second, the repair
 * is the same whatever the cause: hand the query to a general reformulator.
 *
 * So the only decision left that scales is not "why did this fail" but
 * "will the retry fix it". If that IS predictable, a cheap local check can
 * skip the retries that would be wasted. If it is NOT, then the answer is
 * simply to retry everything the scorer flags and accept the waste —
 * which is less machinery than any version of the cascade.
 *
 * Measuring "no" is the useful outcome here, because it closes a design
 * question rather than opening a project.
 *
 * ── Two populations, because the retry fires on both ──────────────────
 *
 *   MISS   retrieval did NOT put the answering document in the rows the
 *          answer gets. The retry's job. Baseline 0% by construction, so
 *          any hit is a real recovery.
 *   HIT    retrieval already got it. The retry should not fire here, but
 *          the scorer's false positives mean it will — at the 30% budget,
 *          three in ten. So HARM has to be measured, not assumed: a retry
 *          that recovers half the misses and breaks a third of the hits is
 *          not worth having.
 *
 * ── What is held fixed ───────────────────────────────────────────────
 *
 * The prompt and the quota merge are copied from measure-rewrite.js so the
 * numbers are comparable to the ones already recorded there. Budget is
 * MAX_OUTPUT_ROWS for both the baseline and the retry, because the answer
 * prompt receives every row up to that cap (serializeQueryContext.js:359)
 * and an earlier version of that file scored rewrites against a budget of
 * four while the baseline got twelve.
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
import runTools from "@williambrendel/llms/src/claude/tools.js";

import { extract, FEATURE_NAMES } from "../server/scorer-features.js";
import { fitLogistic } from "./logistic.js";
import { SERVER_DIR } from "./eval-dataset.js";

const IN = path.join(SERVER_DIR, "baselines/scorer.json");
const CACHE = path.join(SERVER_DIR, "baselines/retry.json");
const FLOOR = CONFIG.RETRIEVAL.floor;
const CAP = MAX_OUTPUT_ROWS;
/** How many already-working queries to put through the retry, for harm. */
const HARM_SAMPLE = 80;

/** Identical to measure-rewrite.js, so the numbers stay comparable. */
const PLAN = (question) =>
  `A visitor asked this of a personal page that answers questions about one person — ` +
  `William Brendel, an engineering and machine-learning executive. The page answers ` +
  `from a written corpus about his career, how he runs teams, decisions he has made, ` +
  `and what he is looking for.\n\n` +
  `Question: ${JSON.stringify(question)}\n\n` +
  `The corpus is searched by embedding similarity, and it is written as QUESTIONS and ` +
  `answers about him. Rewrite the visitor's question into 1 to 3 search queries that ` +
  `will match that material. Each must be phrased as a question about HIM, in plain ` +
  `words. Resolve what the visitor is really asking: if they name a company, ask about ` +
  `the sector's substance rather than the company; if they ask for "the one thing", ` +
  `still produce the queries that would let someone choose.\n\n` +
  `Reply with JSON only: {"queries":["…"],"wants":"one"|"several","why":"≤12 words"}`;

const parse = (text) => {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    const queries = (Array.isArray(o.queries) ? o.queries : [])
      .filter(q => typeof q === "string" && q.trim())
      .slice(0, 3)
      .map(q => q.replace(/\s+/g, " ").trim());
    return queries.length ? { queries, wants: o.wants, why: o.why } : null;
  } catch { return null; }
};

const featurise = (row) => {
  const above = row.union.filter(h => h.s >= FLOOR);
  const kept = above.slice(0, CAP).map(h => ({ documentId: h.id, score: h.s }));
  const segTops = row.segs.map((hs) => {
    const o = hs.filter(h => h.s >= FLOOR);
    return o.length ? Math.max(...o.map(h => h.s)) : 0;
  });
  return {
    ...extract({ rows: kept, segTops, nSeg: row.nSeg, words: row.words }),
    found: kept.some(r => r.documentId === row.documentId) ? 1 : 0,
    // Kept so the MERGE variant below can be measured without re-retrieving
    // the original query.
    original: kept,
  };
};

const auc = (xs, ys) => {
  const pos = xs.filter((_, i) => ys[i] === 1), neg = xs.filter((_, i) => ys[i] === 0);
  if (!pos.length || !neg.length) return null;
  let w = 0;
  for (const p of pos) for (const n of neg) w += p > n ? 1 : p === n ? 0.5 : 0;
  return w / (pos.length * neg.length);
};

const rng = (seed) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

const groupFolds = (rows, k, seed) => {
  const groups = [...new Set(rows.map(r => r.group))].sort();
  const rand = rng(seed);
  for (let i = groups.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [groups[i], groups[j]] = [groups[j], groups[i]];
  }
  const of = new Map(groups.map((g, i) => [g, i % k]));
  return Array.from({ length: k }, (_, f) => ({
    train: rows.filter(r => of.get(r.group) !== f),
    test: rows.filter(r => of.get(r.group) === f),
  }));
};

const main = async () => {
  // Fail fast, loudly. config.js calls dotenv.config() with no path, so the
  // key is read from `.env` RELATIVE TO CWD — which is server/ when npm
  // runs this and the repo root when a person runs `node server/scripts/...`
  // by hand. Without this check that mistake costs nothing but looks like
  // 183 individual API failures and reports NaN% at the end.
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error(
      "ANTHROPIC_API_KEY not set. config.js reads .env relative to the working " +
      "directory, and it lives in server/. Run this from there:\n" +
      "  npm --prefix server run measure-retry");
  }
  if (!fs.existsSync(IN)) {
    throw new Error(`No ${IN} — run: npm --prefix server run measure-scorer -- --refeature`);
  }
  const src = JSON.parse(fs.readFileSync(IN, "utf8")).rows;
  const feats = src.map(r => ({ ...featurise(r), q: r.q, documentId: r.documentId }));

  const miss = feats.filter(f => !f.found);
  const hit = feats.filter(f => f.found);
  // Deterministic sample, so a re-run reuses the cache instead of paying
  // for a different 80 questions.
  const rand = rng(7);
  const harm = [...hit].sort(() => rand() - 0.5).slice(0, HARM_SAMPLE);
  const todo = [...miss.map(f => ({ ...f, pop: "MISS" })), ...harm.map(f => ({ ...f, pop: "HIT" }))];

  console.log(`floor ${FLOOR}, cap ${CAP} rows`);
  console.log(`${miss.length} misses (the retry's job) + ${harm.length} of ${hit.length} hits (harm sample)`);
  console.log(`= ${todo.length} Haiku calls, about $${(todo.length * 0.0012).toFixed(2)}\n`);

  const cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, "utf8")) : { results: {} };
  cache.results ??= {};
  // Only a definitive outcome counts as done. An error is a thing to retry,
  // not a result — caching it as one meant a rerun after fixing the cause
  // skipped every query and re-reported the same failure.
  const done = (q) => {
    const r = cache.results[q];
    return !!r && !r.error && ("after" in r || r.noPlan);
  };
  for (const q of Object.keys(cache.results)) {
    if (cache.results[q]?.error) delete cache.results[q];
  }
  const have = todo.filter(t => done(t.q)).length;
  console.log(`${have}/${todo.length} already cached — ${todo.length - have} calls to make\n`);

  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store, resolver] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  const rowsFor = async (q) => {
    const a = await analyzeQuery(q);
    const { results } = await retrieve({
      analysis: a, store, resolver,
      searchOptions: CONFIG.RETRIEVAL, maxOutputRows: CAP,
    });
    return results;
  };

  /** Round-robin, so a lower-scoring facet still gets shelf space. */
  const quota = async (qs) => {
    const lists = [];
    for (const q of qs) lists.push(await rowsFor(q));
    const out = [], seen = new Set();
    for (let i = 0; out.length < CAP && i < CAP; i++) {
      let added = false;
      for (const list of lists) {
        const next = list.find(r => !seen.has(r.documentId));
        if (!next || out.length >= CAP) continue;
        out.push(next); seen.add(next.documentId); added = true;
      }
      if (!added) break;
    }
    return out;
  };

  // Backfill: an entry from before rows were captured still has its PLAN,
  // and the plan is the only part that cost money. Re-retrieving from it is
  // free, so a cache built by an earlier version is upgraded in place
  // rather than thrown away and paid for again.
  let filled = 0;
  for (const t of todo) {
    const r = cache.results[t.q];
    if (!r || r.error || r.noPlan || Array.isArray(r.rows) || !Array.isArray(r.queries)) continue;
    const rr = await quota(r.queries);
    r.rows = rr.map(x => ({ id: x.documentId, s: x.score }));
    r.after = rr.map(x => x.documentId).includes(t.documentId) ? 1 : 0;
    filled++;
  }
  if (filled) {
    fs.writeFileSync(CACHE, `${JSON.stringify({ built: new Date().toISOString(), floor: FLOOR, ...cache }, null, 1)}\n`);
    console.log(`backfilled rows for ${filled} cached plans — no model calls\n`);
  }

  let n = 0;
  for (const t of todo) {
    n++;
    if (done(t.q)) continue;
    let plan = null;
    try {
      const r = await runTools(
        // 1500, not 400: measure-rewrite.js records that at 400 every call
        // came back stopped on max_tokens with the JSON truncated mid-key,
        // which reads exactly like a refusal. Same trap, same note.
        { ...CONFIG.HAIKU55, max_tokens: 1500, thinking: undefined, maxRetries: 1 },
        PLAN(t.q), { maxSteps: 1 },
      );
      plan = parse(r?.output?.text);
    } catch (e) {
      cache.results[t.q] = { pop: t.pop, error: String(e.message || e) };
      fs.writeFileSync(CACHE, `${JSON.stringify(cache, null, 1)}\n`);
      continue;
    }
    if (!plan) {
      cache.results[t.q] = { pop: t.pop, noPlan: true };
    } else {
      const rows = await quota(plan.queries);
      cache.results[t.q] = {
        pop: t.pop, queries: plan.queries, why: plan.why,
        after: rows.map(r => r.documentId).includes(t.documentId) ? 1 : 0,
        // The rows themselves, so variants on how to USE them can be
        // measured later without paying for the plan again.
        rows: rows.map(r => ({ id: r.documentId, s: r.score })),
      };
    }
    // Written every call: an interrupted run must not pay twice.
    fs.writeFileSync(CACHE, `${JSON.stringify({ built: new Date().toISOString(), floor: FLOOR, ...cache }, null, 1)}\n`);
    if (n % 20 === 0) console.log(`  ${n}/${todo.length}…`);
  }

  // ── Did it work at all? ─────────────────────────────────────────────
  const got = (pop) => todo.filter(t => t.pop === pop)
    .map(t => ({ ...t, r: cache.results[t.q] }))
    .filter(x => x.r && !x.r.error && !x.r.noPlan);
  const M = got("MISS"), H = got("HIT");
  const rec = M.filter(x => x.r.after === 1).length;
  const broke = H.filter(x => x.r.after === 0).length;

  console.log(`\nDOES THE RETRY WORK?\n`);
  console.log(`  RECOVER  ${rec}/${M.length} = ${((rec / M.length) * 100).toFixed(1)}% of misses now find their document`);
  console.log(`           (baseline 0% by construction — these are queries retrieval missed)`);
  console.log(`  HARM     ${broke}/${H.length} = ${((broke / H.length) * 100).toFixed(1)}% of working queries BROKEN by the retry`);
  const noPlan = todo.filter(t => cache.results[t.q]?.noPlan).length;
  const errs = todo.filter(t => cache.results[t.q]?.error).length;
  if (noPlan || errs) console.log(`  (${noPlan} returned no usable plan, ${errs} errored)`);

  // ── The question: is recovery PREDICTABLE from the original query? ──
  console.log(`\nIS RECOVERY PREDICTABLE? — from features of the ORIGINAL query only\n`);
  const rows = M.map(x => ({ ...x, y: x.r.after, group: x.documentId }));
  const ys = rows.map(r => r.y);
  const base = ys.reduce((t, v) => t + v, 0) / ys.length;
  console.log(`  ${rows.length} misses, ${(base * 100).toFixed(1)}% recovered.`);
  console.log(`  "retry everything" is the baseline: it recovers all ${(base * 100).toFixed(0)}% and wastes the rest.\n`);
  console.log("  signal           AUC    reading");
  for (const f of FEATURE_NAMES) {
    const a = auc(rows.map(r => r[f]), ys);
    const far = a === null ? 0 : Math.abs(a - 0.5);
    console.log(`  ${f.padEnd(15)} ${a === null ? "  —  " : a.toFixed(3)}  ` +
      `${far < 0.06 ? "no signal" : far < 0.12 ? "weak" : "worth a look"}`);
  }

  if (rows.length >= 40) {
    const preds = [], yy = [];
    for (let seed = 1; seed <= 8; seed++) {
      for (const { train, test } of groupFolds(rows, 4, seed)) {
        if (!train.some(r => r.y === 1) || !train.some(r => r.y === 0)) continue;
        const { score } = fitLogistic(train, FEATURE_NAMES);
        for (const r of test) { preds.push(score(r)); yy.push(r.y); }
      }
    }
    const a = auc(preds, yy);
    console.log(`\n  all ${FEATURE_NAMES.length} features, held out (grouped 4-fold x 8 assignments): AUC ${a === null ? "—" : a.toFixed(3)}`);
    console.log(`  0.5 means the original query tells you NOTHING about whether the retry will work.`);
  }

  console.log(`\n  If no signal separates them, skip the prediction: retry everything the`);
  console.log(`  scorer flags. That is less machinery than deciding which retries to skip,`);
  console.log(`  and the measurement above is what licenses leaving it out.`);

  // ── Replace, or add? ────────────────────────────────────────────────
  //
  // The retry above REPLACES the original rows with the rewrite's. That is
  // what measure-rewrite.js did too, and it is almost certainly why the
  // harm rate is as high as it is: a query that already retrieved its
  // answer has that answer thrown away and a reformulation's rows put in
  // its place. There is no reason to do that. The answer prompt takes a
  // fixed number of rows and does not care where they came from, so the
  // original and the rewrite can compete for the same slots on score.
  //
  // Free to measure: the plans are cached, so this is retrieval only.
  const merged = (x) => {
    const all = [...(x.original ?? []).map(r => ({ id: r.documentId, s: r.score })),
      ...(x.r.rows ?? [])];
    const seen = new Set();
    return all.sort((a, b) => b.s - a.s)
      .filter(r => !seen.has(r.id) && seen.add(r.id))
      .slice(0, CAP)
      .map(r => r.id);
  };
  const haveRows = [...M, ...H].every(x => Array.isArray(x.r.rows));
  let RECOVER_M = null, HARM_M = null;
  if (haveRows) {
    const recM = M.filter(x => merged(x).includes(x.documentId)).length;
    const brokeM = H.filter(x => !merged(x).includes(x.documentId)).length;
    RECOVER_M = recM / M.length;
    HARM_M = brokeM / H.length;
    console.log(`\n\nREPLACE vs ADD — same rewrite, different way of using it\n`);
    console.log("  strategy                     recovers   breaks");
    console.log(`  replace the original rows      ${((rec / M.length) * 100).toFixed(1)}%     ${((broke / H.length) * 100).toFixed(1)}%`);
    console.log(`  merge with them by score      ${(RECOVER_M * 100).toFixed(1)}%     ${(HARM_M * 100).toFixed(1)}%`);
    console.log(`\n  Merging cannot lose a row the original had unless the rewrite's rows`);
    console.log(`  outscore it, so the break rate should fall. Whether recovery falls too`);
    console.log(`  is the real question: the original's rows take slots the rewrite wanted.`);
  } else {
    console.log("\n(cache predates row capture — re-run after deleting baselines/retry.json to compare replace vs add)");
  }

  // ── What the harm rate does to every earlier conclusion ─────────────
  //
  // The scorer was measured on the assumption that a needless escalation
  // costs $0.0012 and a round-trip. It does not. It costs a HARM-rate
  // chance of breaking an answer that already worked, and that is a
  // different kind of cost entirely — it makes the gate's PRECISION
  // matter, not its recall, which inverts how the operating point should
  // be chosen.
  //
  // So combine the two measurements instead of reading them apart: for a
  // gate with a given catch/waste profile, what happens to the whole set?
  const nMiss = miss.length, nHit = hit.length;
  const STRATEGIES = [["replace", rec / M.length, broke / H.length]];
  if (RECOVER_M !== null) STRATEGIES.push(["merge", RECOVER_M, HARM_M]);

  const gates = [
    // [name, share of misses caught, share of hits wrongly flagged]
    ["no gate — retry everything", 1.00, 1.00],
    ["top1 >= 0.70 (the cheap bar)", 0.35, 0.03],
    ["the scorer @ 20% budget", 0.61, 0.20],
    ["the scorer @ 30% budget", 0.71, 0.30],
  ];

  for (const [strategy, RECOVER, HARM] of STRATEGIES) {
    console.log(`\n\nEND TO END (${strategy}) — the gate, then the retry, over all ${nMiss + nHit} queries\n`);
    console.log(`  recovers ${(RECOVER * 100).toFixed(1)}% of the misses it is given`);
    console.log(`  breaks   ${(HARM * 100).toFixed(1)}% of the hits it is wrongly given`);

    // Break-even: the gate is only worth having if its flagged set is
    // mostly genuine misses. p*RECOVER must exceed (1-p)*HARM.
    const breakEven = HARM / (RECOVER + HARM);
    console.log(`  so the gate needs ${(breakEven * 100).toFixed(1)}% PRECISION just to break even\n`);

    console.log("  gate                           fixed  broken    NET   precision  worth it?");
    for (const [name, catchRate, wasteRate] of gates) {
      const flaggedMiss = nMiss * catchRate, flaggedHit = nHit * wasteRate;
      const fixed = flaggedMiss * RECOVER, brokenN = flaggedHit * HARM;
      const prec = flaggedMiss / (flaggedMiss + flaggedHit || 1);
      const net = fixed - brokenN;
      console.log(`  ${name.padEnd(30)} ${fixed.toFixed(0).padStart(4)}   ${brokenN.toFixed(0).padStart(4)}   ` +
        `${net >= 0 ? "+" : ""}${net.toFixed(0).padStart(4)}     ${(prec * 100).toFixed(0).padStart(3)}%     ` +
        `${prec > breakEven ? (net > 12 ? "yes" : "barely") : "NO"}`);
    }
    console.log(`\n  Net is queries, out of ${nMiss + nHit}. Read NET, not fixed: a gate that`);
    console.log(`  fixes more in absolute terms can still be the worse choice.`);
  }
};

main().catch(err => { console.error(err); process.exit(1); });
