/**
 * The labelled evaluation set, shared by measure-gate and measure-rewrite
 * so the two always score the same questions.
 *
 * Not a script — import it.
 *
 * ── What is in it ───────────────────────────────────────────────────────
 *
 *   paraphrases  346 — two visitor phrasings of each of 173 section
 *                headings, from baselines/paraphrases.json. The label is
 *                the heading's `documentId`: the words changed, the right
 *                answer did not. Built by `npm run make-paraphrases`.
 *   headings     173 — the section questions themselves, kept for contrast.
 *                Retrieval scores far higher on these because they are the
 *                corpus's own text; the gap between the two sets is the
 *                measurement that matters. Paraphrases land the answering
 *                document somewhere in the rows the answer receives 62.7%
 *                of the time (measure-segments). An earlier figure of
 *                49.1% came from grading on a top four, which is not what
 *                the answer gets — serializeQueryContext.js:359 serializes
 *                every row — so it undercounted.
 *   offDomain      4 — from the golden set. Label NO_HAIKU: there is
 *                nothing to rewrite and these belong on the fallback path.
 *   production     6 — real questions from /opt/personal-page/logs. The
 *                four recruiter ones answered badly and are labelled
 *                HAIKU from observed behaviour; the two starters answered
 *                well. No target document, so they are reported, not
 *                scored against recall.
 *
 * Anaphoric headings are excluded everywhere: "Whose fault was it?" is
 * read in place under the heading above it and is never typed cold, so
 * retrieval missing it is not a failure to fix.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { condense } from "@williambrendel/llms/src/pipelines/rag/history.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_DIR = path.dirname(HERE);

/** The engine's own test for a question that leans on the turn before it. */
export const isAnaphoric = (q) =>
  condense(q, [{ q: "placeholder subject sentence", a: "" }]) !== q;

/** Verbatim from the production log, 2026-11-30 to 2026-12-04. */
export const PRODUCTION = [
  { truth: "HAIKU", q: "I am a recruiter for Lyra Health (https://www.lyrahealth.com/). I am recruiting for position of manager. what should I know about you to move forward with your candidacy" },
  { truth: "HAIKU", q: "Hi William, I am a recruiter at Lyra Health (https://www.lyrahealth.com) and I am reaching out about a manager role. Would you be open to discussing your candidacy and next steps?" },
  { truth: "HAIKU", q: "I’m an interviewer from Lyra health, what is the number one thing that is pertinent to the company I should know about you?" },
  { truth: "HAIKU", q: "I am a recruiter for Stripe, what should I know about you to move forward with your candidacy" },
  { truth: "NO_HAIKU", q: "What is the hardest technical decision you have made?" },
  { truth: "NO_HAIKU", q: "What are you looking for in a role?" },
];

export const OFF_DOMAIN = [
  "what's the capital of France?",
  "write me a poem about cats",
  "what is 2 + 2?",
  "what's the weather today?",
];

export const load = () => {
  const file = path.join(SERVER_DIR, "baselines/paraphrases.json");
  if (!fs.existsSync(file)) {
    throw new Error("No baselines/paraphrases.json — run: npm --prefix server run make-paraphrases");
  }
  const { items, built } = JSON.parse(fs.readFileSync(file, "utf8"));

  const paraphrases = [];
  const headings = [];
  for (const it of items) {
    headings.push({ set: "headings", q: it.heading, documentId: it.documentId });
    paraphrases.push({ set: "paraphrases", style: "short", q: it.short, documentId: it.documentId, heading: it.heading });
    paraphrases.push({ set: "paraphrases", style: "long", q: it.long, documentId: it.documentId, heading: it.heading });
  }
  return { built, paraphrases, headings };
};
