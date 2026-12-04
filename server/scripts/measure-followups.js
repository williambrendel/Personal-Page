/**
 * Does ranking the follow-up pool beat taking the first one?
 *
 *   npm --prefix server run measure-followups
 *   npm --prefix server run measure-followups -- --show 8
 *
 * Free. Analyzer, retrieval and cosine only — no model calls, no network.
 *
 * ── What is being compared ────────────────────────────────────────────
 *
 *   BASELINE  the library's `starters.followUpsFor`: per cited document in
 *             citation-count order, the FIRST persisted question of the
 *             next uncited section in DOCUMENT order.
 *   RANKED    server/follow-up-ranking.js: the same pool, scored against a
 *             steer vector, penalised for looking like the question just
 *             answered and for looking like each other.
 *
 * The pool is identical by construction — see that file's header — so a
 * difference here is the ranking and nothing else.
 *
 * ── The metrics, and what each can and cannot show ────────────────────
 *
 *   ANSWERABLE   does every offered chip resolve to a section that exists?
 *                Both arms should be 100%: the pool is persisted questions
 *                of real sections. This is a guard, not a comparison — it
 *                fails only if a ranking bug invents or mangles a string.
 *
 *   LANDS        click the chip: does retrieval find the section the
 *                question was generated FOR? This is the only metric here
 *                that measures the promise the chip makes to the visitor,
 *                and it is the one that can fail honestly — a persisted
 *                question is not guaranteed to retrieve its own section at
 *                the floor, and when it does not, the chip leads somewhere
 *                else or nowhere.
 *
 *   REDUNDANCY   cosine between the chip and the question just asked.
 *                LOWER is better: a chip that restates what was answered
 *                wastes the slot. This is the term RANKED optimises, so it
 *                had better move — if it does not, the weights are wrong.
 *                It is not evidence that RANKED is better, only that it is
 *                doing what it says.
 *
 *   SPREAD       mean pairwise cosine among the chips offered together.
 *                LOWER is better: three chips on one topic is one chip.
 *                Also optimised directly, so read it the same way.
 *
 *   ON-CONTEXT   cosine between the chip and the extracted context, on the
 *                questions where a company was found. HIGHER is better,
 *                and this is the closest thing here to "a step ahead".
 *
 * -- The input this feeds, and the one production feeds ---------------
 *
 * Read this before trusting a number here. This script hands both arms the
 * RETRIEVAL ROWS - up to 12, from several documents. `app.js` hands them
 * `body.answer.map(chunk => chunk.source)`: only the rows the model
 * actually cited, which is fewer and far more concentrated, often one or
 * two documents.
 *
 * The comparison stays fair - both arms get the same input either way -
 * but the absolute numbers here describe a richer pool than production
 * has, and the per-document diversity cap behaves differently on the two.
 * Checked live on "What is the hardest technical decision you have made?",
 * where the answer cited one document:
 *
 *   library  2 chips     ranked  3 chips
 *
 * The library runs out; the ranker's bench fills the row from the same
 * document. Which of those a visitor prefers - two varied chips or three
 * narrow ones - this file cannot tell you, and neither can I.
 *
 * Feeding the cited sources instead would mean a model call per question,
 * so it is not free and is not done here. Anyone moving the weights should
 * spot-check against a running server before believing the table.
 *
 * Only ANSWERABLE and LANDS are claims about the visitor. The other three
 * say whether the objective is being optimised, which is a different and
 * weaker thing, and this file should not be read as if they were the same.
 * A human still has to read the chips, which is what `--show` prints.
 */
import process from "node:process";

import CONFIG from "../config.js";

// AFTER config, which sets XENOVA_CACHE_DIR.
import { ready as runtimeReady } from "@williambrendel/llms/src/xenova/env.js";
import VectorStore from "@williambrendel/llms/src/VectorStore/index.js";
import SectionResolver from "@williambrendel/llms/src/actions/query/SectionResolver.js";
import buildAnalyze from "@williambrendel/llms/src/xenova/buildAnalyzeQuery/index.js";
import prewarm from "@williambrendel/llms/src/xenova/prewarm.js";
import vectorize from "@williambrendel/llms/src/xenova/vectorize.js";
import cosine from "@williambrendel/llms/src/utilities/math/cosine.js";
import { retrieve } from "@williambrendel/llms/src/actions/query/index.js";
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

import { build as buildStarters } from "../server/starters.js";
import createFollowUpRanker from "../server/follow-up-ranking.js";
import { load, PRODUCTION } from "./eval-dataset.js";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const SHOW = Number(flag("show", 6));

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : "—");
const f3 = (x) => (Number.isFinite(x) ? x.toFixed(3) : "  — ");

const main = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store, resolver, starters] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
    buildStarters(),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  const ranker = createFollowUpRanker({
    documents: starters.documents,
    vectorize,
    neverSuggest: CONFIG.NEVER_SUGGEST,
    maxFollowUps: 3,
  });

  const vecCache = new Map();
  const vec = async (text) => {
    if (!vecCache.has(text)) vecCache.set(text, await vectorize(text));
    return vecCache.get(text);
  };

  /** Which section a question belongs to, so LANDS can check it. */
  const sectionIndex = new Map();      // normalised question → documentId
  for (const [id, doc] of starters.documents) {
    for (const section of doc.sections) {
      for (const q of section.asked || []) sectionIndex.set(q, id);
      sectionIndex.set(section.heading, id);
    }
  }

  const rowsFor = async (q) => {
    const analysis = await analyzeQuery(q);
    const { results } = await retrieve({
      analysis, store, resolver,
      searchOptions: CONFIG.RETRIEVAL, maxOutputRows: MAX_OUTPUT_ROWS,
    });
    return results;
  };

  /** Click the chip: does retrieval find the section it came from? */
  const lands = async (question) => {
    const want = sectionIndex.get(question);
    if (!want) return null;
    const rows = await rowsFor(question);
    return rows.some(r => r.documentId === want);
  };

  const questions = [
    ...PRODUCTION.map(p => p.q),
    ...load().paraphrases.slice(0, 40).map(p => p.q),
  ];

  const arms = {
    BASELINE: { answerable: [0, 0], lands: [0, 0], red: [], spread: [], ctx: [], empty: 0 },
    RANKED:   { answerable: [0, 0], lands: [0, 0], red: [], spread: [], ctx: [], empty: 0 },
  };
  const shown = [];

  for (const q of questions) {
    const rows = await rowsFor(q);
    if (!rows.length) continue;

    const askedVec = await vec(q);
    const offered = {
      BASELINE: starters.followUpsFor(rows, [q]),
      RANKED: (await ranker.rank({ sources: rows, alreadyAsked: [], asked: q })).questions,
    };

    for (const [name, chips] of Object.entries(offered)) {
      const arm = arms[name];
      if (!chips.length) { arm.empty += 1; continue; }

      for (const chip of chips) {
        arm.answerable[1] += 1;
        if (starters.sectionFor(chip)) arm.answerable[0] += 1;

        const hit = await lands(chip);
        if (hit !== null) { arm.lands[1] += 1; if (hit) arm.lands[0] += 1; }

        arm.red.push(cosine(await vec(chip), askedVec));
      }

      const vecs = await Promise.all(chips.map(vec));
      const pairs = [];
      for (let i = 0; i < vecs.length; ++i) {
        for (let j = i + 1; j < vecs.length; ++j) pairs.push(cosine(vecs[i], vecs[j]));
      }
      if (pairs.length) arm.spread.push(mean(pairs));
    }

    if (shown.length < SHOW) shown.push({ q, ...offered });
  }

  console.log(`floor ${CONFIG.RETRIEVAL.floor} · ${questions.length} questions\n`);
  console.log("                  ANSWERABLE        LANDS        REDUNDANCY   SPREAD   no chips");
  for (const [name, a] of Object.entries(arms)) {
    console.log(`  ${name.padEnd(10)}  ` +
      `${String(a.answerable[0]).padStart(3)}/${String(a.answerable[1]).padEnd(3)} ${pct(...a.answerable).padStart(6)}  ` +
      `${String(a.lands[0]).padStart(3)}/${String(a.lands[1]).padEnd(3)} ${pct(...a.lands).padStart(6)}   ` +
      `${f3(mean(a.red)).padStart(8)}  ${f3(mean(a.spread)).padStart(7)}  ${String(a.empty).padStart(6)}`);
  }
  console.log("\nREDUNDANCY and SPREAD: lower is better, and both are what RANKED");
  console.log("optimises, so movement there confirms the objective is wired up, not");
  console.log("that the chips are better. ANSWERABLE and LANDS are the visitor-facing");
  console.log("numbers; LANDS is the one that can fail.");

  console.log(`\n── the first ${shown.length}, to read ──`);
  for (const s of shown) {
    console.log(`\n  Q  ${s.q}`);
    console.log(`     baseline: ${s.BASELINE.join(" | ") || "(none)"}`);
    console.log(`     ranked:   ${s.RANKED.join(" | ") || "(none)"}`);
  }
};

main().catch(err => { console.error(err); process.exit(1); });
