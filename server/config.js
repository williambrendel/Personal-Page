import dotenv from "dotenv";
import path from "node:path";
import { VEC_DTYPE } from "@williambrendel/llms/src/VectorStore/Document/constants.js";
import { HAIKU55_CONFIG, SONNET55_CONFIG } from "@williambrendel/llms/src/claude/config.js";
// A leaf module: no imports of its own, so it cannot pull in anything under
// src/xenova before XENOVA_CACHE_DIR is assigned below. See the note above.
import { ABSOLUTE_FLOOR } from "@williambrendel/llms/src/VectorStore/constants.js";

// ESM hoists every import above the module body, so this runs AFTER the
// imports above — unlike the require() it replaced, which ran before them.
//
// That is safe only because of what those two imports are. VEC_DTYPE is a
// frozen enum. llms/src/claude/config DOES read the environment at load
// time, for the API key in its BASE preset, but it calls dotenv itself
// first, so it reads a populated environment — and the two model configs
// below override `apiKey` from this module's body anyway, after the
// dotenv.config() here, so the presets' copy is never the one used.
//
// It also matters that llms/src/claude/config reaches nothing under
// src/xenova: the XENOVA_CACHE_DIR assignment below must happen before
// anything imports llms/src/xenova/env, and an import added above that
// pulls in the embedding runtime would move the cache back inside
// node_modules, where `npm ci` deletes it and every deploy re-downloads
// ~125MB. Verified when these presets were introduced; re-check it if the
// imports above change.
//
// Anything added above that reads process.env at load time without running
// dotenv itself breaks silently, with an undefined value rather than an error.
dotenv.config({ quiet: true });

const ROOT = import.meta.dirname;

// Point the ONNX model cache outside node_modules.
//
// llms resolves its default cache relative to its own package directory,
// which lands in node_modules/llms/.model_cache — a path `npm ci` deletes.
// Without this, every deploy would re-download ~125MB from HuggingFace at
// boot. Set before anything imports llms/src/xenova/env — ESM evaluates
// dependencies depth-first in source order, so every module here imports
// ../config.js above llms/src/xenova/env.js, and this runs first.
process.env.XENOVA_CACHE_DIR ||= path.join(ROOT, ".model_cache");

// In production, never reach HuggingFace at boot.
//
// llms defaults XENOVA_ALLOW_REMOTE_MODELS to "true", so if the runtime
// wants a file .model_cache does not have, it downloads it instead of
// failing. On a 1 GB t4g that is the worst of both outcomes: a slow boot
// that may also exhaust memory, triggered by a missing file nobody noticed.
// Failing loudly means the deploy's health check catches it and the old
// release keeps serving.
//
// Left unlocked outside production on purpose: `npm run ingest` and a first
// run on a new machine legitimately need to fetch the model once.
if (process.env.NODE_ENV === "production") {
  process.env.XENOVA_ALLOW_REMOTE_MODELS ||= "false";
}

// Pricing now comes from the library, which carries the same numbers.
//
// This file used to hold its own rate card, on the stated grounds that
// llms's table was "the Jan-2025 table" and stale. That is no longer true:
// llms/src/claude/modelPricing.js lists $0.10/$0.125/$0.01/$0.50 for Haiku
// 5.5 and $2.00/$2.50/$0.10/$10.00 for Sonnet 5.5, which is exactly what
// this duplicated. Two copies of a rate card is one copy that goes stale
// silently, and the cost line in `npm run ask` is the only place anyone
// would notice.
//
// The one thing the library's table cannot express is still worth knowing:
// Haiku 5.5 is priced by prompt length, and these are the rates for prompts
// of 100,000 tokens or fewer. A longer prompt pays 5x ($0.50 / $0.625 /
// $0.05 / $2.50), and Pricing holds one rate card, so a >100K prompt is
// logged 5x low. Not a concern here — retrieval caps context at a handful of
// sections and a full request runs ~4K tokens — but it would be if the
// corpus or the context budget grew by an order of magnitude.

/**
 * Answer-path model. Haiku 5.5 — cheapest tier, and this is a
 * retrieve-and-paraphrase task. Swap to SONNET55 if voice quality doesn't
 * hold up against real questions.
 *
 * Ten times cheaper than the Haiku 4.5 this replaced ($0.10/$0.50 against
 * $1/$5), which takes a query from roughly $0.005 to $0.0005.
 *
 * No `temperature`: Haiku 5.5 rejects it (verified against the live API),
 * unlike Haiku 4.5 which accepted it. `thinking: adaptive` is the inverse —
 * valid here, rejected on 4.5. The two Haikus are not drop-in compatible.
 *
 * Thinking is OFF for cost, not correctness. Adaptive works fine with the
 * JSON output contract — run.js filters to text blocks, so thinking blocks
 * never reach parseResponseJson, and three consecutive runs produced valid
 * JSON. It just costs 20-40% more output tokens ($0.0012 against $0.0010 per
 * query) for a retrieve-and-paraphrase task that does not visibly benefit.
 *
 * Turn it on if answer quality ever needs the headroom; measure first.
 */
const HAIKU55 = Object.freeze({
  ...HAIKU55_CONFIG,

  // apiKey explicitly, rather than inheriting the preset's. The preset reads
  // the environment when llms's own config module is evaluated; this reads it
  // in this module's body, after dotenv has run. Both work today, and only
  // one of them keeps working if llms ever changes when it reads.
  apiKey: process.env.ANTHROPIC_API_KEY,

  // 4096, not the preset's 16000. An answer drawing on several sections plus
  // its follow-up questions ran past 2048 and was cut mid-string, so the JSON
  // would not parse; 4096 is the headroom that fixed it. Output is billed per
  // token used, not per token allowed, so a higher ceiling costs nothing —
  // but it also bounds nothing, and this path answers strangers.
  max_tokens: 4096,

  // OFF, against the preset's adaptive, for cost rather than correctness.
  // Adaptive works fine with the JSON output contract — run.js filters to
  // text blocks, so thinking blocks never reach parseResponseJson. It just
  // costs 20-40% more output tokens ($0.0012 against $0.0010 per query) for a
  // retrieve-and-paraphrase task that does not visibly benefit. Turn it on if
  // answer quality ever needs the headroom; measure first.
  thinking: undefined,

  // 3, against the preset's 5. A visitor is waiting.
  maxRetries: 3,
});

/**
 * Ingest-path model. Augmentation quality compounds across every query, so
 * this stays on a stronger model than the answer path.
 *
 * Sonnet 5.5 rather than Sonnet 5: identical base and output pricing, half
 * the cache-read rate.
 *
 * `temperature: null` is deliberate — Sonnet 5.5 rejects the parameter, and
 * null is dropped by the Config class, so a value inherited from the merge
 * base can never reach the request.
 *
 * Thinking is left on here, unlike the answer path. Ingest runs once per
 * corpus change rather than per visitor, so the extra output tokens are
 * negligible, and augmentation quality compounds across every later query.
 */
const SONNET55 = Object.freeze({
  ...SONNET55_CONFIG,

  // See HAIKU55 above for why the key is set explicitly.
  apiKey: process.env.ANTHROPIC_API_KEY,

  // The preset already carries max_tokens 16000 and adaptive thinking, which
  // is what this path wants, so neither is repeated here. Why 16000 matters
  // is still worth recording: augmentation emits one row per (fact, angle)
  // pair, so a dense section — stories/iscribe_turnaround lists six separate
  // achievements — can need well over 4096 tokens. Past the ceiling the JSON
  // array is cut mid-write and fails to parse, which surfaced as "response is
  // not a valid JSON array" and failed identically on every retry.
  //
  // Thinking stays on here, unlike the answer path: ingest runs once per
  // corpus change rather than per visitor, so the extra output tokens are
  // negligible, and augmentation quality compounds across every later query.

  // Deliberate, and not in the preset. Sonnet 5.5 rejects `temperature`, and
  // null is dropped by the Config class, so a value inherited from a merge
  // base can never reach the request.
  temperature: null,

  // 3, against the preset's 5. Ingest is batched and re-runnable.
  maxRetries: 3,
});

/**
 * The retrieval floor. The default is the production value and the only
 * one that ships; RETRIEVAL_FLOOR overrides it for measurement.
 *
 * The override exists because the floor's own documentation (see RETRIEVAL
 * below) was settled with `npm run coverage` — the real engine, counting
 * grounded answers — and coverage.js's header warns that approximating
 * retrieval to stay free is what made an earlier version of it wrong. So
 * sweeping the floor has to go through the real engine, and that needs a
 * knob rather than an edit to this line.
 *
 * Validated rather than trusted. A value below ABSOLUTE_FLOOR is a no-op,
 * because the library prunes there first; at or above 1 nothing is ever
 * retrieved. Both silently measure something other than what was asked
 * for, so they throw. `Number("")` is 0 and `Number("x")` is NaN, and a
 * `||` default would swallow both.
 */
const DEFAULT_RETRIEVAL_FLOOR = 0.68;
const retrievalFloor = () => {
  const raw = process.env.RETRIEVAL_FLOOR;
  if (raw === undefined || raw.trim() === "") return DEFAULT_RETRIEVAL_FLOOR;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < ABSOLUTE_FLOOR || n >= 1) {
    throw new Error(
      `RETRIEVAL_FLOOR must be a number in [${ABSOLUTE_FLOOR}, 1) — got ${JSON.stringify(raw)}`);
  }
  return n;
};

export default Object.freeze({
  ROOT,
  PORT: Number(process.env.PORT) || 3002,
  /**
   * CORS origin.
   *
   * In production this must be the site and nothing else: the API spends real
   * money per request, so any page that can call it can spend Will's budget
   * from a visitor's browser, and guard.js limits by IP — which is the
   * visitor's, not the embedder's. "*" would let any site mount this as a
   * free Claude proxy.
   *
   * Default by environment rather than a bare "*": production locks to the
   * site, everything else stays open so `npm run site` on :8000, a file://
   * page, or curl all keep working. ALLOWED_ORIGIN overrides either way, so
   * a staging host can set its own.
   */
  ALLOWED_ORIGIN: process.env.ALLOWED_ORIGIN
    || (process.env.NODE_ENV === "production" ? "https://william-brendel.com" : "*"),

  MARKDOWNS: path.join(ROOT, "data/markdowns"),
  DATASET:   path.join(ROOT, "data/vectorized-dataset"),

  /**
   * The dtype `npm run ingest` writes vectors at.
   *
   * int16, matching the store on disk. This has to be set, not left to the
   * default, because of how the gap would otherwise show up: a float32
   * document in an int16 store is perfectly readable, so nothing would fail.
   * Re-ingesting one markdown file would quietly write float32 back, and the
   * conversion would come undone one file at a time with no symptom except a
   * store that stopped getting smaller.
   *
   * int16 and not int8, measured on this corpus with llms
   * scripts/verifyMigration.js at the production floor of 0.70, 300 real
   * queries:
   *
   *     dtype   same k        swapped pairs   decisions   top result   store
   *     int16   300/300       1               99.7%       100%         12.5 MB
   *     int8    272/300       476             50.0%       100%          6.3 MB
   *
   * int8 keeps the single best answer but changes how many rows come back on
   * roughly one query in ten, which changes the context the model answers
   * from. The 6 MB it saves over int16 is not worth that.
   *
   * int16 is also the FASTEST dtype as of llms v1.19.0, not a tax paid for
   * the smaller store: the SIMD kernel's i32x4.dot_i16x8_s does 8
   * multiply-accumulates per instruction, so the first pass runs ~11x
   * rather than ~5.5x for float32. Narrower values mean more per lane.
   */
  VEC_DTYPE: VEC_DTYPE.INT16,

  ANSWER_PROMPT:  path.join(ROOT, "prompts/answer.ppl"),
  // Domain-specific. The vendored llms copy is written for water-treatment
  // reference docs — it asks for sensory descriptors (colour, texture, smell)
  // and its examples are organisms and chemicals. Against first-person career
  // stories it generates near-useless rows.
  AUGMENT_PROMPT: path.join(ROOT, "prompts/augment-section.ppl"),

  // PRICING is no longer exported: nothing outside this file read it, and
  // the rates now live in llms. Each model config still carries its own
  // `pricing`, which is what the cost line in `npm run ask` uses.
  HAIKU55,
  SONNET55,

  /**
   * The liveness probe for the answer path — one real Claude call on a
   * timer, reported at GET /health/model. See server/model-probe.js for why
   * it is a separate endpoint from /health and must stay one.
   *
   * Five minutes: the failure this was written for ran for eleven days, and
   * one interval is the bound on how long the next one can. 288 calls a day
   * of ~20 tokens costs less than a single visitor's question, so there is
   * nothing to trade off against detection speed here.
   *
   * Two consecutive failures before alarming, which at this interval is ten
   * minutes of transient trouble. Auth failures bypass the threshold — a 401
   * does not clear by waiting, and that is the case this exists for.
   */
  MODEL_PROBE: Object.freeze({
    intervalMs: 300_000,
    timeoutMs: 20_000,
    failureThreshold: 2,
    graceMs: 60_000,
  }),

  /**
   * Looking up the company behind a recruiter's question.
   *
   * See server/server/company-context.js for why this is worth a network
   * call at all: without it, "what should I know about you to move forward
   * with your candidacy" retrieves literally nothing, and with one sentence
   * about the company it retrieves the four documents a human would pick.
   *
   * The numbers here are cost control, not tuning. This page is public and
   * a web search is billed per call, so the gate is a regex that costs
   * nothing, the cache means a firm is looked up once, and maxPerDay is the
   * bound that holds even if both are defeated — at roughly a cent a search
   * it caps this line of the bill near 40 cents a day, well under the
   * existing globalPerDay answer budget.
   *
   * cacheTtlMs is deliberately long. What a company does changes on the
   * scale of years, and a stale sentence about a company is a far smaller
   * problem than paying to re-learn it every morning.
   *
   * Set enabled: false and the page answers exactly as it did before.
   */
  COMPANY_CONTEXT: Object.freeze({
    enabled:    process.env.COMPANY_CONTEXT !== "off",
    /**
     * PROTOTYPE, off unless COMPANY_STEER=on. Let what the company does
     * steer RETRIEVAL as well as the answer, by appending a question-shaped
     * line derived from the lookup.
     *
     * company-context.js records that appending the company summary cost
     * recall (12 → 9) and concluded the lookup belongs in the answer block
     * only. That test used a DECLARATIVE sentence, and this corpus is
     * answers to questions, so a statement is the wrong shape — which is
     * why RECRUITER_REWRITE is itself a question. Phrased AS A QUESTION and
     * ADDED to the generic rewrite rather than replacing it, the measured
     * result is different; see `npm run measure-expansion`:
     *
     *   Lyra Health   base → add   +what_im_looking_for, +iscribehealth
     *                              -distributed_teams, -how_i_run_teams
     *   Anthropic     base → add   +heali_ai, +crossroads_venture_studio, +ai_slop
     *   Stripe        base → add   no change at all
     *
     * Stripe is the control: nothing in this corpus is about payments, and
     * the additive form is inert there rather than harmful. REPLACING the
     * generic rewrite is what must not ship — on Stripe it collapses
     * retrieval from 11 rows to 1.
     *
     * ── Why this is still off, and what to measure before turning it on ──
     *
     * The numbers above are row counts and document sets, and
     * `measure-gates` has since shown that row count is the wrong unit
     * here. The generic rewrite this one ADDS to already floods retrieval
     * to the 12-row cap on every question it touches, and on 20 of 71 real
     * questions the flood pushes the answering document off the bottom —
     * recall 78.9% without it, 52.1% with it. Appending a second question
     * to that competes for the same twelve slots.
     *
     * So "+what_im_looking_for, +iscribehealth" is not evidence of a gain;
     * it is evidence of churn, and the measurement that would settle it is
     * whether the ANSWERING document survives, which needs a question set
     * with known targets. Until that exists for recruiter questions, this
     * stays off. Flipping it on the strength of the table above would
     * repeat exactly the mistake that table was built from.
     */
    steerRetrieval: process.env.COMPANY_STEER === "on",
    maxPerDay:  40,         // llms gatedActions enforces, per process per UTC day
    maxUses:    2,          // web searches inside one lookup
    maxSteps:   4,          // model calls inside one lookup
    // The lookup measured 3.3s to 5.4s. llms 2.11.0 derives the round's
    // budget from this (longest timeout + 500ms), so this one number bounds
    // it: worst case ~8.5s added to a recruiter question, nothing to any
    // other question.
    timeoutMs:  8_000,
    maxChars:   400,
    cacheTtlMs: 30 * 24 * 60 * 60 * 1000,
    missTtlMs:  24 * 60 * 60 * 1000,   // an unknown name costs once a day, not once a question
  }),

  /**
   * Only the feature-extraction model is ever loaded. A bare prewarm()
   * would pull all five defaults — including t5-base and
   * LaMini-Flan-T5-783M — roughly 1.2GB, which OOMs a 1GB box.
   */
  PREWARM: Object.freeze({ features: true }),


  /**
   * Classifier configuration.
   *
   * NLI is disabled deliberately. `isLowConfidence` is computed as
   * `bgeMargin < lowConfidence || maxRawCosine < absoluteLow`, so zeroing both
   * makes the NLI trigger unreachable. Measured effect: steady-state RSS drops
   * from 587MB to 281MB, because nli-deberta-v3-xsmall never lazy-loads.
   *
   * That matters twice over: it's what makes a 512MB instance safe, and the
   * 83MB model would be unshippable to a browser if we port retrieval client-side.
   *
   * With NLI gone, classification rests entirely on anchor cosine — so TECHNICAL
   * and SUPPORT anchors below are load-bearing, not optional. They're exemplar
   * phrasings of what a visitor actually types, not category descriptions.
   */
  CLASSIFIER: Object.freeze({
    thresholds: { lowConfidence: 0, absoluteLow: 0 },
    classes: {
      TECHNICAL: {
        description: "a question about William's work, career, background, or how he thinks",
        anchors: [
          "what did you do at Snap?",
          "tell me about your time at Amazon",
          "what's your background?",
          "what have you worked on?",
          "tell me about a time you failed",
          "how do you handle disagreement with your team?",
          "how do you run a team?",
          "what do you think about technical debt?",
          "tell me about your PhD",
          "what are your strengths and weaknesses?",
          "what would you do in your first 90 days?",
          "have you worked in healthcare?",
          "what's a project you're proud of?",
          "why did you leave your last role?",
          "what are you looking for?",
          "how do you feel about firing people?",
          "what's your favorite book?",
          "how big was your team?",
          "have you raised funding?",
          "what do you think the industry looks like in five years?",

          // Added 2026-10-15. The anchors above were written for a corpus of
          // 28 career-fact documents, and every one of them is a specific,
          // past-tense question about a job. The corpus has since grown to 50
          // and gained whole shapes of content they do not cover: origin
          // stories, convictions, personal background, the book, hobbies.
          //
          // The symptom was severe and silent. "How did you get into AI?" —
          // the literal first header in stories/how_i_ended_up_in_ai.md —
          // classified as CONVERSATIONAL at 0.22, so the segment was dropped
          // BEFORE retrieval ran and the model declined a question the corpus
          // answers at length. No retrieval floor could have rescued it.
          //
          // Casually-phrased questions were scoring worse than formal ones,
          // which is backwards for a page whose visitors are mostly casual.
          // Anchors are embedded at engine build, so adding them costs a
          // restart, not a re-ingest.
          "how did you get into AI?",
          "how did you end up doing this?",
          "where are you from?",
          "how did you end up in the United States?",
          "tell me something interesting about yourself",
          "what's your best story?",
          "what do you do outside of work?",
          "what are your hobbies?",
          "what are your values?",
          "what do you believe about AI?",
          "what keeps you awake at night?",
          "have you written a book?",
          "how old are you?",
          "can you work in Europe?",
          "why should I hire you?",
          "what was your childhood like?",
          "what's the most misunderstood thing about you?",

          // Added 2026-11-09, same failure as the 2026-10-15 batch, found by
          // npm run calibrate-gate: "How do you handle burnout?" classified
          // CONVERSATIONAL and was dropped before retrieval, although
          // perspective/work_hours.md answers it and the LONGER phrasing
          // ("...for yourself or across your team?") retrieves it fine.
          // Short, plain questions about wellbeing and working style had no
          // anchor near them.
          "how do you handle burnout?",
          "how do you deal with stress?",
          "what are your working hours?",
          "how do you handle conflict on a team?",
          "how do you give feedback?",
          "what motivates you?",

          // Added 2026-11-11. background/this_page.md — six sections on how
          // this site works, and the thing a technical interviewer is most
          // likely to ask about, since it is the one piece of his work they
          // can see running. Not one anchor was near it.
          //
          // "Did you build this page yourself?" classified CONVERSATIONAL
          // and was dropped before retrieval. So were "Did you build this
          // site yourself?" and "Who built this?". "Is this a chatbot?"
          // happened to clear the bar, which is why this looked like one
          // stubborn phrasing rather than a hole: four ways of asking the
          // same question, and only the one that named a technology worked.
          //
          // The anchors below are about the artefact rather than the career,
          // which is the shape none of the others had.
          "did you build this page yourself?",
          "who built this site?",
          "how does this chat work?",
          "is this a chatbot?",
          "what is this site built with?",
          "are these your real answers or is the AI making them up?",
          "how do you stop it hallucinating?",
          "did you write all of this yourself?",
        ],
      },
      SUPPORT: {
        description: "the visitor wants to contact William, hire him, or book time",
        anchors: [
          "how can I get in touch?",
          "what's your email?",
          "can we set up a call?",
          "how do I book time with you?",
          "I'd like to talk about a role",
          "are you available for consulting?",
          "can I see your resume?",
          "what's your LinkedIn?",
        ],
      },
    },
  }),

  /**
   * Retrieval tuning.
   *
   * `floor` is the cosine cutoff. The library default (ABSOLUTE_FLOOR, 0.3)
   * assumes a topically diverse corpus; every section here is about one
   * person, so scores compress into a narrow band well above 0.3 and the
   * default prunes nothing — every query returned the full 12 rows.
   *
   * Swept against a 19-query labeled set (`npm run tune-floor`), after the
   * segmentation fix in llms v1.4.0:
   *
   *   floor   hit@1   hit@3   rows
   *   0.30     67%     93%    12.0
   *   0.74     60%     93%     5.5
   *   0.78     67%     93%     3.6   <- chosen
   *   0.82     73%     93%     2.1
   *   0.84     60%     73%     1.7
   *
   * These read WORSE than the pre-fix numbers (hit@1 87%, hit@3 100%), and
   * that is worth understanding rather than treating as a regression.
   *
   * Before the fix, multi-sentence headers were not recognised as headers and
   * leaked into the corpus as content, so a document could occupy several of
   * the top slots with header text that matched a question almost verbatim —
   * these headers are written as questions. hit@3 is measured per document,
   * so extra sections from the target document inflated it. The old score was
   * partly measuring "did a header match", not "did we retrieve content worth
   * answering from".
   *
   * Section count fell 125 -> 94 with the fix. Answer quality is unchanged on
   * spot checks: the failure and disagreement queries both still return the
   * right story from a single source.
   *
   * 0.82 scores slightly better but sits one step from a cliff at 0.84. 0.78
   * keeps hit@3 at 93% with margin, for 1.5 more rows of context.
   *
   * Re-run the sweep after any corpus or segmentation change.
   */
  /**
   * Cosine floor for retrieval.
   *
   * 0.70, chosen by running the 50-question executive interview battery
   * through the real engine (`npm run coverage`) rather than by sweeping the
   * golden set. Grounded answers, out of 50:
   *
   *     floor 0.82 -> 14      floor 0.78 -> 21
   *     floor 0.74 -> 31      floor 0.70 -> 40
   *
   * Note this CONTRADICTS `npm run tune-floor`, which recommends 0.82. That
   * sweep is not wrong, it is answering a different question: its golden set
   * is 15 short factual lookups ("what did you do at Snap?"), and a short
   * query against a short section scores high. Real visitors ask long,
   * multi-clause behavioural questions, which score lower against the same
   * sections — so a floor tuned on the golden set silently hides material
   * that is present and relevant.
   *
   * Verified at 0.70, because more recall is only good if it stays honest:
   *   - the answers newly surfaced are genuinely grounded, not stitched —
   *     spot-checked on the questions that flipped from declined to answered
   *   - off-topic still declines cleanly (sourdough, World Cup, "write me a
   *     scraper") with no source attached
   *
   * Lower floors return more rows, so context cost per query rises. At this
   * corpus size that is fractions of a cent and worth it.
   *
   * ── 2026-12-03: 0.70 -> 0.68 ──────────────────────────────────────────
   *
   * Re-run through the same instrument (`npm run coverage`, real engine,
   * grounded answers out of 50) plus a retrieval-recall sweep over 346
   * visitor-phrased questions with known answering documents
   * (`npm run measure-floor`), and a new off-domain guard
   * (`npm run check-offdomain`):
   *
   *   floor   answered/50   thin   declined   recall   mean rows
   *   0.70        37          10       3       60.7%      7.4
   *   0.68        41           6       3       70.2%      9.3   <- chosen
   *   0.65         -           -       -       78.0%     11.1
   *   0.60        46           3       1       80.1%     11.9
   *
   * Note 0.70 measures 37 here against the 40 recorded above; the corpus
   * has changed since, so the comparison that counts is within this run.
   *
   * 0.60 answers five more, and it is tempting. It is not taken because of
   * what `npm run golden` shows about the questions that must NOT retrieve:
   *
   *   floor   "capital of France" rows   "what is 2 + 2?" rows
   *   0.68              0                          0
   *   0.65              0                          2
   *   0.62              4                          5
   *   0.60              6                          7
   *
   * At 0.68 off-domain retrieval is unchanged — nothing comes back, as
   * before. At 0.60 six irrelevant sections reach the answer prompt for a
   * question about France.
   *
   * The visible behaviour at 0.60 is still correct: check-offdomain shows
   * all nine off-domain questions declining or citing under an explicit
   * disclaimer, and that holds even at ABSOLUTE_FLOOR (0.30), where
   * nothing is pruned at all. Which is itself worth recording — the
   * ANSWER PROMPT is what keeps off-domain questions honest here, not this
   * floor. The reason to stop at 0.68 is margin, not an observed failure:
   * at 0.60 the decline depends entirely on the model's judgement with six
   * off-topic sections in front of it, and that is a worse place to be one
   * prompt edit from.
   *
   * Changing this value shifts every recorded row in the golden set, so
   * `npm run golden -- --write` is required after it, and the diff read.
   */
  RETRIEVAL: Object.freeze({ floor: retrievalFloor() }),

  /** Greeting shown when the analyzer sees a bare greeting and nothing else. */
  GREETING: "Hi — I'm William. Ask me about my work, my background, or how I think about building things.",

  /**
   * Openers offered when there is nothing to generate follow-ups from.
   *
   * The library's buildSimpleResponse() returns followUpQuestions: [] for
   * every path that skips retrieval — a bare greeting, an off-topic decline,
   * and the fallback. Those are exactly the moments a visitor has least idea
   * what to ask, and until now each one was a dead end.
   *
   * Curated rather than generated, deliberately: there is no retrieved
   * context to generate from, these need to be instant and free, and they are
   * the one place the page gets to choose what it shows off. Each maps to a
   * section that answers it well.
   *
   * STARTER_COUNT are sampled per response so a second visit looks different.
   */
  /**
   * Opening suggestions. Two fields because a chip and a question want
   * different lengths: the chips sit on one line under the input bar, so the
   * label is a topic of a word or two, while `q` is the question actually
   * sent — the retrieval is only as good as the sentence it gets, and "Big
   * tech" on its own retrieves nothing.
   *
   * EVERY STARTER MUST BE A QUESTION THE CORPUS ANSWERS. A chip is a
   * promise: the page offered it, so it had better not come back with "I
   * haven't written that up". "What's the hardest technical decision you've
   * made?" sat here for a day doing exactly that — nothing in the corpus is
   * written as an answer to it, and no amount of retrieval tuning conjures
   * one. Before adding a starter, ask it and read what comes back.
   *
   * A bare noun ("Background", "Hard calls") reads as a filing cabinet and
   * tells a visitor nothing about what they would get. The label is a claim
   * in his own voice instead — "Why I left big tech", "A project that
   * failed" — short enough for a row, specific enough to be worth pressing.
   * The row widens past the bar to hold them, and scrolls where it cannot.
   */
  STARTERS: Object.freeze([
    // The behavioural set a recruiter actually works from — failure,
    // conflict, pressure, obstacle, a hard call, people decisions — each
    // one taken from a question the corpus is literally written to answer.
    // `npm --prefix server run check-starters` asks all of them and fails
    // on any that come back "I haven't written that up".
    //
    // `from` is what makes a chip free. It names the corpus sections that
    // answer the question, and server/server/starters.js reads them at boot
    // and serves them verbatim — no retrieval, no Claude, no latency. The
    // page already knows the answer before the visitor presses anything.
    // Those sections are therefore written as complete STAR answers on
    // their own, because they are published exactly as they stand.
    {
      label: "A time I failed",
      q: "Tell me about a time you failed. What's your biggest mistake?",
      // Three sections, because the first one is the admission and the two
      // after it are the cost and the change — which is the half of the
      // answer a recruiter is actually listening for. They were written as
      // the continuation, so no part of this is rewritten to fit the chip.
      from: [
        "stories/heali_overbuilt_before_validating.md#Tell me about a time you failed. What's your biggest mistake? Tell me about a major project that failed under your watch. Tell me about a real failure at a senior level, as a founder or an executive.",
        "stories/heali_overbuilt_before_validating.md#What did that mistake cost you?",
        "stories/heali_overbuilt_before_validating.md#What did you learn from failing? What did you change?",
      ],
    },
    {
      label: "A time I disagreed",
      q: "Tell me about a time you disagreed with someone.",
      // The opening section is only the setup — it ends on "the technology
      // was already built and working", which is a situation, not a
      // disagreement. What he objected to, what he did about it, and how it
      // landed are the next three.
      from: [
        "stories/snap_beauty_score_filter.md#Tell me about a time you disagreed with someone",
        "stories/snap_beauty_score_filter.md#Why did you object to that? What worried you?",
        "stories/snap_beauty_score_filter.md#How do you handle disagreement with your team?",
        "stories/snap_beauty_score_filter.md#How did the disagreement resolve?",
      ],
    },
    {
      label: "A call under pressure",
      q: "Tell me about a critical decision you made under severe time pressure.",
      // Skips "What's the principle you took from that?" on purpose: it is
      // the generalisation rather than the story, and it makes a better
      // follow-up than a paragraph in the middle of one.
      from: [
        "stories/iscribe_outage_night.md#Tell me about a critical decision you made under severe time pressure",
        "stories/iscribe_outage_night.md#What did you do in the first hour?",
        "stories/iscribe_outage_night.md#Did you fix it?",
      ],
    },
    {
      label: "My biggest obstacle",
      q: "What's the biggest obstacle you've had to get past?",
      from: ["stories/told_id_never_make_it.md#What's the biggest obstacle you've had to get past?"],
    },
    {
      label: "Letting someone go",
      q: "Tell me about a time you had to manage a layoff or let someone go.",
      from: ["stories/heali_letting_someone_go.md#Tell me about a time you had to manage a layoff or let someone go"],
    },
    {
      label: "What I'm proudest of",
      q: "What's an achievement you're proud of?",
      from: ["stories/iscribe_turnaround.md#What's an achievement you're proud of?"],
    },
    {
      label: "My hardest technical call",
      q: "What's the hardest technical decision you've made?",
      from: ["stories/iscribe_azure_or_aws.md#What's the hardest technical decision you've made? What's the hardest technical call you've had to make?"],
    },
    {
      label: "Onboarding my own boss",
      q: "Tell me about onboarding a senior or executive hire.",
      from: [
        "stories/onboarding_my_own_director.md#Tell me about onboarding a senior or executive hire",
        "stories/onboarding_my_own_director.md#What does onboarding someone more senior than you actually involve?",
      ],
    },
    {
      label: "What my critics say",
      q: "How would your toughest critic describe you?",
      from: ["perspective/how_i_see_myself.md#How would your toughest critic describe you?"],
    },
    {
      label: "My leadership style",
      q: "What's the most misunderstood aspect of your leadership style?",
      // How he runs teams first, then what people misread about it. The
      // chip says "My leadership style", and the answer that belongs under
      // that is the Formula One pit stop — passion, speed and precision —
      // not the narrower question of what gets misunderstood about it. On
      // its own the second section reads as a correction to something the
      // visitor was never told.
      from: [
        "perspective/how_i_run_teams.md#What's your management style? How do you run teams?",
        "perspective/how_i_see_myself.md#What's the most misunderstood aspect of your leadership style?",
      ],
    },
    // Not behavioural, because not every visitor is a recruiter.
    {
      label: "The values I lead by",
      q: "What are your core values?",
      // Two sections: the list on its own is a list, and the one that
      // follows is why it is that list and not a poster in a lobby.
      from: [
        "perspective/core_values.md#What are your core values? What do you stand for?",
        "perspective/core_values.md#Which one matters most to you, and why that one?",
      ],
    },
    {
      label: "What I want next",
      q: "What are you looking for in a role?",
      from: [
        "logistics/what_im_looking_for.md#What kind of role are you looking for?",
        "logistics/what_im_looking_for.md#Why do you want to join our company? What kind of company suits you?",
      ],
    },
    {
      label: "What I'm building now",
      q: "What are you doing now? What's your current role?",
      from: ["career/what_im_doing_now.md#What are you doing now? What's your current role? What are you working on?"],
    },
    {
      label: "The book I co-wrote",
      q: "Have you written a book? What's your chapter about?",
      from: [
        "background/book.md#Have you written a book? Are you a published author?",
        "background/book.md#What's your chapter about? What did you contribute?",
      ],
    },
  ].map(Object.freeze)),
  STARTER_COUNT: 3,

  /**
   * Sections that answer when asked, and are never suggested.
   *
   * Not every answer should be advertised. Some exist because a visitor
   * deserves a straight reply if they raise it themselves — and offering
   * the same thing unprompted, as a button, turns a fair answer into a
   * subject he brought up about himself.
   *
   * Why he left iScribeHealth is the clear case: there is a straight,
   * accurate answer in the corpus on purpose, and a chip reading "Why did
   * you leave your last role?" under an unrelated answer is the page
   * volunteering it. The bio discrepancy is the same shape — worth having
   * an answer to, not worth raising.
   *
   * The three protected-characteristic questions are here for a sharper
   * reason than taste. On 2026-12-03 a recruiter asked this page what she
   * should know to move his candidacy forward; retrieval landed on
   * background/demographics_and_eligibility ("The standard screening
   * questions"), and the page answered by offering her three chips: age,
   * gender and race, and veteran status. A recruiter who clicks one has
   * been led by the candidate's own site into asking a question that is
   * unlawful to screen on in the US. The answers stay — they are factual
   * and neutral, and someone who types the question deserves a straight
   * reply — but the page must never be the one to raise them.
   *
   * Work authorization and location are deliberately NOT here: both are
   * lawful to ask, and the dual US/EU answer is a genuine advantage worth
   * surfacing.
   *
   * Listed by heading. Everything the section carries is suppressed with
   * it: the heading itself, and the phrasings augmentation generated for
   * it, which would otherwise come back as follow-ups by another route.
   * Retrieval is untouched — ask directly and you get the answer.
   */
  /**
   * Rank the follow-up pool instead of taking the first of each.
   *
   * PROTOTYPE, off unless FOLLOW_UP_RANKING=on. The pool is unchanged —
   * persisted questions of uncited sections of cited documents, which is
   * why nothing here can offer a question the corpus cannot answer. What
   * changes is which of them is picked: see server/follow-up-ranking.js.
   *
   * `npm run measure-followups`, 46 questions, 126 chips per arm:
   *
   *                  ANSWERABLE   LANDS     REDUNDANCY   SPREAD
   *   library           100.0%    98.4%        0.498      0.506
   *   ranked            100.0%   100.0%        0.473      0.523
   *
   * LANDS — click the chip, does retrieval find the section the question
   * was written for — is the only visitor-facing number that can fail, and
   * it goes to 100%. REDUNDANCY, distance from the question just answered,
   * improves. SPREAD gets WORSE: the library's one-question-per-document
   * rule is a blunt but effective diversity constraint, and scoring plus a
   * capped-and-benched version of the same rule does not fully replace it.
   *
   * That is one metric against two, on a small set, with the two that
   * improved being the ones the ranker optimises directly. It is not
   * enough to flip, and the reason this is a flag and not a replacement.
   * What would settle it is the thing the measurement cannot see: whether
   * a visitor clicks. The qualitative difference is large on recruiter
   * questions — the Lyra query goes from "Can you give me the one-minute
   * version of who you are?" to "Which big companies have you shipped AI
   * at?" — and small to negative elsewhere.
   */
  FOLLOW_UP_RANKING: process.env.FOLLOW_UP_RANKING === "on",

  NEVER_SUGGEST: Object.freeze([
    "Why did you leave your last role? What happened at iScribeHealth?",
    "Your book says two-time founder and the page says three — which is it?",
    "How old are you? When were you born?",
    "Are you a protected veteran?",
    "What's your gender? What's your race or ethnicity?",
  ]),

  /**
   * Where one line per question is appended, or null for stdout only.
   *
   * Outside the release directory on purpose: a deploy unpacks a new
   * /opt/personal-page/releases/<sha> and moves the `current` symlink, so a
   * log kept beside the code is thrown away every time the thing worth
   * diagnosing gets more frequent. stdout goes to the journal regardless —
   * `journalctl -u personal-page` — and this file is the copy that can be
   * read without root and kept longer than the journal holds.
   */
  QUERY_LOG: process.env.QUERY_LOG
    || (process.env.NODE_ENV === "production"
        ? "/opt/personal-page/logs/queries.log"
        : null),

  /**
   * Rate limits. Sized for a personal page: a genuinely curious visitor asks
   * a handful of questions, so 15/hour is generous for humans and hostile to
   * scripts. globalPerDay is the spend bound — at ~$0.01/query it caps the
   * daily API bill near $6 even if every per-IP limit is evaded.
   */
  RATE_LIMITS: Object.freeze({
    perIpPerHour: 15,
    perIpPerDay:  40,
    globalPerDay: 600,
  }),

  /** Shown to the visitor when a limit trips. In William's voice, not HTTP-speak. */
  MESSAGES: Object.freeze({
    hourlyLimit: "That's a lot of questions in one go — give it an hour and ask me more. If you'd rather just talk, book time with me using the calendar icon on this page.",
    dailyLimit:  "You've hit my daily limit for one visitor. Happy to keep going tomorrow — or book time with me using the calendar icon on this page.",
    globalCap:   "I'm getting more questions than usual today and have paused to keep the bill sane. Try tomorrow, or book time with me using the calendar icon on this page.",
  }),

  /** Used when the LLM fails validation after every retry. */
  FALLBACK: "Something went wrong on my end answering that. Try rephrasing, or book time with me using the calendar icon on this page.",
});
