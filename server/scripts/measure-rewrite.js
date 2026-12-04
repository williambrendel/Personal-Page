/**
 * When the gate fires, is the Haiku first pass WORTH it?
 *
 *   npm --prefix server run measure-rewrite
 *
 * COSTS MONEY — one Haiku call per question, ~20 questions. Everything
 * else in the measure-* family is free; this one is not, because the thing
 * under test is a model call.
 *
 * ── What is measured ────────────────────────────────────────────────────
 *
 * `measure-gate.js` labels a question HAIKU when the corpus demonstrably
 * answers it (data/follow-ups.questions.json keys the question to its
 * `documentId`) and retrieval as typed does NOT put that document among
 * the rows the answer receives.
 *
 * That makes the success criterion objective and brutal: after the rewrite,
 * is the right document in those rows? Before the rewrite it is in none of
 * them — that is what the label means — so the baseline is 0% by
 * construction and any hit is a genuine recovery.
 *
 * Three ways of using what the pass returns, because a rewrite that
 * retrieves well in isolation is worthless if the merge throws it away:
 *
 *   first    retrieve on the single best rewritten query
 *   union    retrieve on all of them, merge by score, keep the top BUDGET
 *   quota    retrieve on each, take the best (BUDGET / n) from each,
 *            round-robin
 *
 * `quota` is the one worth watching. The budget is fixed whatever happens,
 * so three queries returning twelve rows each still get squeezed into it —
 * and without a quota the loudest query takes all the slots and the
 * decomposition buys nothing.
 *
 * BUDGET is MAX_OUTPUT_ROWS (12), set where `pick` is defined. This header
 * said "four" everywhere until 2026-12-04, describing a budget the code had
 * already stopped using: an earlier version really did merge into four
 * while the baseline got twelve, which handicapped every rewrite variant
 * and inverted the verdict. The number is deliberately not repeated as a
 * literal here, so the prose cannot drift from the constant again.
 *
 * The recruiter questions from production have no target document, so they
 * are reported separately: what they retrieved, for reading, not scoring.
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
import runTools from "@williambrendel/llms/src/claude/tools.js";
import { load, PRODUCTION } from "./eval-dataset.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.dirname(HERE);

/**
 * The first pass. Deliberately NOT given the corpus: it is told what kind
 * of material exists, because handing it the section list would let it
 * copy headings and the measurement would flatter itself.
 */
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

const main = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);

  const [store, resolver] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  const rowsFor = async (text) => {
    const analysis = await analyzeQuery(text);
    const { results } = await retrieve({
      analysis, store, resolver,
      searchOptions: CONFIG.RETRIEVAL,
      maxOutputRows: MAX_OUTPUT_ROWS,
    });
    return results;
  };

  // Both directions, on visitor-phrased questions with known targets.
  //
  //   recover  the rewrite is given questions retrieval ALREADY MISSES.
  //            Baseline recall@4 is 0 by construction, so any hit is real.
  //   harm     the rewrite is given questions retrieval ALREADY GETS RIGHT.
  //            Baseline is 100%. Anything below that is damage.
  //
  // `harm` is the measurement that decides whether a triage gate is worth
  // building at all. 37% of visitor-phrased questions fail retrieval
  // (measure-segments), so a gate firing on most of the traffic barely
  // beats rewriting everything — UNLESS rewriting breaks the 63% that
  // worked. Then precision matters and the gate earns its keep. So:
  // measure the damage before designing the gate.
  //
  // Both directions are graded on the document appearing anywhere in the
  // rows the answer receives, and every variant now merges into the same
  // budget the live answer gets (MAX_OUTPUT_ROWS). An earlier run graded
  // on a top four and merged into four, which handicapped the rewrites
  // against a baseline that gets twelve; its numbers do not carry over.
  const { paraphrases } = load();
  const SAMPLE = Number(process.env.SAMPLE || 50);

  const graded = [];
  for (const it of paraphrases) {
    // Every row reaches the answer prompt (serializeQueryContext.js:359),
    // so a hit is the document appearing anywhere in them, not in a top four.
    const top = (await rowsFor(it.q)).map(r => r.documentId);
    graded.push({ ...it, hit: top.includes(it.documentId) });
  }
  // Deterministic sample: every nth, so a re-run scores the same questions.
  const every = (list, n) => {
    const step = Math.max(1, Math.floor(list.length / n));
    return list.filter((_, i) => i % step === 0).slice(0, n);
  };
  const recover = every(graded.filter(g => !g.hit), SAMPLE);
  const harm = every(graded.filter(g => g.hit), SAMPLE);

  console.log(`Loaded ${store.length} documents, ${store.vecDim} dimensions.`);
  console.log(`recover: ${recover.length} questions retrieval misses (baseline 0%)`);
  console.log(`harm   : ${harm.length} questions retrieval gets right (baseline 100%)\n`);

  const plan = async (q) => {
    const r = await runTools(
      // 1500, not 400. At 400 every call came back stopped: "max_tokens"
      // with 350 of them spent on thinking and the JSON truncated mid-key,
      // which looked exactly like the model refusing. company-context.js
      // records the same trap for the same reason.
      { ...CONFIG.HAIKU55, max_tokens: 1500, thinking: undefined, maxRetries: 1 },
      PLAN(q), { maxSteps: 1 },
    );
    return parse(r?.output?.text);
  };

  // The answer prompt receives every retrieved row, capped at
  // MAX_OUTPUT_ROWS (12) — serializeQueryContext.js:359. An earlier version
  // of this file merged into a budget of 4, which handicapped every rewrite
  // variant against a baseline that gets 12. Same budget for everyone.
  const BUDGET = MAX_OUTPUT_ROWS;

  const pick = {
    first: async (qs) => (await rowsFor(qs[0])).slice(0, BUDGET),
    union: async (qs) => {
      const all = [];
      for (const q of qs) all.push(...(await rowsFor(q)));
      const seen = new Set();
      return all.sort((a, b) => b.score - a.score)
        .filter(r => !seen.has(r.documentId) && seen.add(r.documentId))
        .slice(0, BUDGET);
    },
    // Round-robin across the plan's queries, so a facet that scores lower
    // than another still gets shelf space instead of being crowded out.
    quota: async (qs) => {
      const lists = [];
      for (const q of qs) lists.push(await rowsFor(q));
      const out = [], seen = new Set();
      for (let i = 0; out.length < BUDGET && i < BUDGET; i++) {
        let added = false;
        for (const list of lists) {
          const next = list.find(r => !seen.has(r.documentId));
          if (!next || out.length >= BUDGET) continue;
          out.push(next); seen.add(next.documentId); added = true;
        }
        if (!added) break;
      }
      return out;
    },
  };

  const evaluate = async (items, label) => {
    const score = { first: 0, union: 0, quota: 0 };
    let planned = 0, noPlan = 0;
    for (const t of items) {
      const p = await plan(t.q);
      if (!p) { noPlan++; continue; }
      planned++;
      for (const [name, fn] of Object.entries(pick)) {
        const top = (await fn(p.queries)).map(r => r.documentId);
        if (top.includes(t.documentId)) score[name]++;
      }
    }
    console.log(`\n${label} — ${planned} planned${noPlan ? `, ${noPlan} no-plan` : ""}`);
    for (const [name, n] of Object.entries(score)) {
      console.log(`  ${name.padEnd(6)} ${String(n).padStart(3)}/${planned}  ${((n / planned) * 100).toFixed(0)}%`);
    }
    return { score, planned };
  };

  const r = await evaluate(recover, "RECOVER (baseline 0%) — higher is better");
  const h = await evaluate(harm, "HARM (baseline 100%) — lower means the rewrite broke it");

  console.log("\nVERDICT");
  for (const name of ["first", "union", "quota"]) {
    const gained = r.score[name] / r.planned;
    const kept = h.score[name] / h.planned;
    console.log(`  ${name.padEnd(6)} recovers ${(gained * 100).toFixed(0)}% of failures, ` +
                `keeps ${(kept * 100).toFixed(0)}% of what already worked ` +
                `(net ${(((gained * r.planned) + (kept * h.planned) - h.planned) >= 0 ? "+" : "")}` +
                `${((gained * r.planned) + (kept * h.planned) - h.planned).toFixed(0)} questions)`);
  }

  console.log(`\n── production recruiter questions (no target document; read, don't score)`);
  for (const { q } of PRODUCTION.filter(x => x.truth === "HAIKU")) {
    const p = await plan(q);
    console.log(`\n  ${q.slice(0, 72)}`);
    if (!p) { console.log("    [no plan]"); continue; }
    console.log(`    wants=${p.wants}  why=${p.why}`);
    for (const sub of p.queries) console.log(`    q: ${sub}`);
    const before = (await rowsFor(q)).map(r => r.documentId);
    const after = (await pick.quota(p.queries)).map(r => r.documentId);
    console.log(`    before: ${before.join(", ") || "(nothing)"}`);
    console.log(`    after : ${after.join(", ") || "(nothing)"}`);
  }
};

main().catch(err => { console.error(err); process.exit(1); });
