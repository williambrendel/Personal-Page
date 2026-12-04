/**
 * Does knowing what the company DOES earn its place in the retrieval query?
 *
 *   npm --prefix server run measure-expansion
 *
 * Deterministic and free. No model calls, no network — the company
 * "lookup" is stubbed with the one sentence a real lookup returns, because
 * what is under test is retrieval, not the lookup.
 *
 * ── The question this settles ───────────────────────────────────────────
 *
 * server/company-context.js records that appending what the company does
 * COST recall (12 → 9) and concludes the lookup belongs in the answer
 * block, never the embedding. That measurement was taken with a
 * DECLARATIVE sentence — "Lyra Health provides mental health care for
 * employers." The corpus is answers to questions and retrieval matches
 * question-to-answer, so a statement is the wrong shape and scores badly.
 * That is why RECRUITER_REWRITE is itself phrased as a question.
 *
 * Nobody had tried the company knowledge phrased AS A QUESTION. This
 * measures three strategies per company:
 *
 *   base     what production sends today: typed + RECRUITER_REWRITE
 *   add      base + a company-aware question
 *   replace  typed + the company-aware question, no generic rewrite
 *
 * ── Why three sectors and not just Lyra ─────────────────────────────────
 *
 * Lyra is the easy case: the corpus is healthcare-heavy, so steering
 * retrieval at healthcare is bound to look good. The strategy is only
 * worth shipping if it does not HARM a company whose sector this corpus
 * knows nothing about. Stripe is that control — there is no payments
 * material here, so a payments question has nothing to match and the
 * honest expected outcome is "no better, and hopefully no worse".
 *
 * Read the output as: which sections reach the answer, not how many rows
 * were retrieved. Four sections is what the resolver passes on, and a
 * question asking for ONE thing is answered out of those four.
 */
import CONFIG from "../config.js";

// AFTER config, which sets XENOVA_CACHE_DIR.
import { ready as runtimeReady } from "@williambrendel/llms/src/xenova/env.js";
import VectorStore from "@williambrendel/llms/src/VectorStore/index.js";
import SectionResolver from "@williambrendel/llms/src/actions/query/SectionResolver.js";
import buildAnalyze from "@williambrendel/llms/src/xenova/buildAnalyzeQuery/index.js";
import prewarm from "@williambrendel/llms/src/xenova/prewarm.js";
import { retrieve } from "@williambrendel/llms/src/actions/query/index.js";
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

import { RECRUITER_REWRITE } from "../server/company-context.js";

/** What the person typed. One template, so the only variable is the company. */
const typed = (company) =>
  `I’m an interviewer from ${company}, what is the number one thing that is ` +
  `pertinent to the company I should know about you?`;

/**
 * The company-aware question, as a two-pass design would derive it from the
 * lookup sentence. Hand-written here: the derivation is the next problem,
 * and measuring retrieval first says whether that problem is worth solving.
 */
const CASES = [
  {
    company: "Lyra Health",
    sector: "mental health benefits",
    inCorpus: true,
    question:
      "Why are you a fit for a mental health care company? What's your experience in healthcare?",
  },
  {
    company: "Anthropic",
    sector: "AI research",
    inCorpus: true,
    question:
      "Why are you a fit for an AI research and safety company? What's your experience in AI?",
  },
  {
    company: "Stripe",
    sector: "payments — THE CONTROL, nothing in this corpus",
    inCorpus: false,
    question:
      "Why are you a fit for a payments and financial infrastructure company? What's your experience in fintech?",
  },
];

const run = async (ctx, query) => {
  const analysis = await ctx.analyzeQuery(query);
  const { results } = await retrieve({
    analysis,
    store: ctx.store,
    resolver: ctx.resolver,
    searchOptions: CONFIG.RETRIEVAL,
    maxOutputRows: MAX_OUTPUT_ROWS,
  });
  return {
    rows: results.length,
    // The sections the answer prompt actually receives, in order.
    sections: results.slice(0, 4).map(r => r.documentId),
  };
};

const main = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);

  const [store, resolver] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });
  const ctx = { store, resolver, analyzeQuery };

  console.log(`Loaded ${store.length} documents, ${store.vecDim} dimensions.\n`);

  for (const c of CASES) {
    const q = typed(c.company);
    const strategies = {
      base:    `${q} ${RECRUITER_REWRITE}`,
      add:     `${q} ${RECRUITER_REWRITE} ${c.question}`,
      replace: `${q} ${c.question}`,
    };

    console.log("=".repeat(78));
    console.log(`${c.company} — ${c.sector}`);
    console.log("=".repeat(78));

    const seen = {};
    for (const [name, query] of Object.entries(strategies)) {
      seen[name] = await run(ctx, query);
      console.log(`\n  ${name.padEnd(8)} ${seen[name].rows} rows`);
      for (const s of seen[name].sections) console.log(`             ${s}`);
    }

    // What changed, which is the only thing worth reading quickly.
    const diff = (a, b) => {
      const A = new Set(seen[a].sections), B = new Set(seen[b].sections);
      const gained = [...B].filter(x => !A.has(x));
      const lost   = [...A].filter(x => !B.has(x));
      return { gained, lost };
    };
    for (const pair of [["base", "add"], ["base", "replace"]]) {
      const { gained, lost } = diff(...pair);
      const label = `${pair[0]} → ${pair[1]}`;
      console.log(`\n  ${label.padEnd(18)} +[${gained.join(", ") || "—"}]  -[${lost.join(", ") || "—"}]`);
    }
    console.log();
  }
};

main().catch(err => { console.error(err); process.exit(1); });
