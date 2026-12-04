/**
 * "Write me a scraper" — a request to do work, not a question about William.
 *
 * ── Why it is decided on the sentence, before any embedding ──────────────
 *
 * A request to BUILD something is not a question about William, and the
 * page has nothing to say to it. Retrieval disagrees, because what it sees
 * is the nouns: "Can you write me a LinkedIn scraper?" scored as SUPPORT,
 * landed on logistics/contact_and_links and came back with "I'd rather you
 * not use a scraper to get to me" — the page reading a request for code as
 * a threat to its owner's privacy. Nobody asked that. "Write me a Python
 * function to sort a list" declines cleanly only because no word in it is
 * anywhere in the corpus.
 *
 * ── Why the beneficiary is the whole test ────────────────────────────────
 *
 * Deliberately narrow: the verb must take a first-person beneficiary
 * ("write ME", "build US"), which is what separates "can you build me a
 * website" from "what would you build in your first 90 days" and "can you
 * build a team from scratch" — both real questions this corpus answers,
 * and neither of them flagged.
 *
 * That narrowness is a claim about false positives over the whole corpus,
 * not about three examples, which is why this lives in its own module
 * rather than inline in app.js: `npm --prefix server run measure-gates`
 * tests it against every paraphrase and heading we have. A gate that
 * cannot be measured is how the last three bugs stayed hidden.
 */
const TASK_REQUEST =
  /\b(write|build|make|create|generate|code|program|script|draft|design|debug|fix|refactor)\s+(me|us)\b/i;

/** What the page says instead of answering. Declines, then offers the one real next step. */
const TASK_REQUEST_DECLINE =
  "That's outside what this page is for — it answers questions about " +
  "me and my work rather than taking on work. If it's something you'd " +
  "want to talk through, book time with me and we can.";

export { TASK_REQUEST, TASK_REQUEST_DECLINE };
