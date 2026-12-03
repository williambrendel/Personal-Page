/**
 * Who is asking, when a recruiter names their company.
 *
 * ── Why this exists ─────────────────────────────────────────────────────
 *
 * On 2026-12-03 a recruiter typed, near enough verbatim:
 *
 *   "I am a recruiter for Lyra Health (https://www.lyrahealth.com/). I am
 *    recruiting for position of manager. what should I know about you to
 *    move forward with your candidacy"
 *
 * Retrieval returned ONE chunk — the relocation paragraph of
 * background/demographics_and_eligibility — and the page answered with a
 * non-answer.
 *
 * TWO separate things were wrong, and it is worth being exact about which
 * one this file fixes, because the obvious theory was wrong. Measured with
 * `npm run retrieve`, documents retrieved:
 *
 *   the question as she typed it .......................................  1
 *   + a sentence on what Lyra Health does ..............................  1
 *   a plain "What should a recruiter know about you? Why are you a fit
 *     for a manager role?" .............................................. 11
 *   her question with that plain phrasing appended ..................... 12
 *   her question + plain phrasing + the company sentence ...............  9
 *
 * So knowing what the company does is NOT what rescues retrieval. The
 * phrasing is. "Candidacy" and "move forward" are process words that match
 * nothing in a corpus about engineering leadership, and appending the
 * question a recruiter MEANS to ask is what reaches this_page,
 * how_i_run_teams, distributed_teams and what_im_looking_for.
 *
 * That part is RECRUITER_REWRITE below: free, deterministic, no network.
 *
 * The company lookup earns its place for the other half — letting the
 * answer bridge to the business the person asking is actually in ("you're
 * in mental-health benefits; the closest thing I've built is…") instead of
 * pitching into a void. It costs a little recall (12 → 9) and buys
 * tailoring. It is polish on top of the rewrite, not the fix.
 *
 * ── What it is allowed to do ────────────────────────────────────────────
 *
 * This page is public and a lookup is billed, so an endpoint that searches
 * whatever a visitor types is both a cost leak and an abuse vector.
 *
 * As of llms 2.10.0 most of that is the library's job: `gatedActions` owns
 * the cache (hits AND misses, so an unknown name costs once), the per-day
 * cap, the timeout, the call ceiling and the provenance label. What is left
 * here is the part that is genuinely about this page:
 *
 *   - `detect`, a regex gate that costs nothing. The question must read as
 *     hiring intent AND carry an entity signal. Almost every question on
 *     this page fails it and never reaches the network. 15 of 16 cases in
 *     the gate suite; the one miss is appositive ("I represent a client,
 *     Acme Robotics, …") and fails safe.
 *   - the own-employer exclusion, read from career/*.md rather than listed,
 *     so hiring him away from a company he worked at never costs a lookup.
 *   - `look`, the lookup itself.
 *
 * ── Context is not the question ─────────────────────────────────────────
 *
 * The summary is NOT appended to the query any more. It goes to the answer
 * call in its own block, labelled with its provenance, and retrieval never
 * sees it. That is the whole reason for the 2.10.0 bump: appending it cost
 * recall (12 documents → 9) for tailoring that belongs in the prompt, not
 * in the embedding.
 *
 * The summary describes the COMPANY. Claims about William keep coming from
 * the corpus; the block's own wording says so.
 */
import fs   from "node:fs";
import path from "node:path";

import CONFIG from "../config.js";
import runTools from "@williambrendel/llms/src/claude/tools.js";

/**
 * Hiring intent. Broad on purpose — this gate only decides whether the
 * SECOND gate is worth evaluating, and the second one is the strict one.
 */
const HIRING = /\b(recruit\w*|hiring|hire|candidacy|candidate|applicant|talent|headhunt\w*|sourcer|job|role|position|opening|opportunity|vacancy|fit for|good fit|interview\w*)\b/i;

/**
 * The question a recruiter means to ask, appended to the one they typed.
 *
 * Not a replacement: her words stay, because they carry the role and
 * anything else she mentioned. This is added so the embedding has something
 * to match. 1 → 12 documents on the real query; see the header.
 */
const RECRUITER_REWRITE =
  "What should a recruiter know about you? Why are you a fit for a manager role?";

/** A URL anywhere in the question is the strongest entity signal there is. */
const URL_IN = /\bhttps?:\/\/([^\s/<>"')]+)/i;

/**
 * "at Lyra Health", "for Acme", "with Stripe, Inc." — the preposition is
 * what makes this safe to run on free text. A bare capitalised word is not
 * enough: "I" and "Why" are capitalised too, and so is the first word of
 * every sentence.
 */
const NAMED_ORG = /\b(?:at|for|with|from|representing|on behalf of)\s+((?:[A-Z][\w&.'-]*)(?:\s+(?:[A-Z][\w&.'-]*|of|and|the)){0,3})\b/;

/** Words that look like a company after a preposition but are not one. */
const NOT_A_COMPANY = new Set([
  "i", "me", "my", "you", "your", "william", "brendel", "us", "we",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "now", "today", "tomorrow", "the", "a", "an", "it", "them", "him", "her",
]);

const normalise = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Organisations this page is already ABOUT, read from the corpus rather
 * than listed here, so hiring somebody away from a company he worked at
 * never costs a search: career/google_youtube.md → "google youtube", which
 * contains "google".
 *
 * A recruiter genuinely writing from Google is the accepted cost. Those are
 * exactly the companies the corpus covers in depth, so retrieval already
 * works for them — which is the whole thing a lookup would have bought.
 */
const OWN_ORGS = (() => {
  try {
    return fs.readdirSync(path.join(CONFIG.MARKDOWNS, "career"))
      .filter(f => f.endsWith(".md"))
      .map(f => normalise(f.replace(/\.md$/, "")));
  } catch { return []; }
})();

const isOwnOrg = key => OWN_ORGS.some(o => o.includes(key) || key.includes(o));

/**
 * Trim a captured name back to the organisation. The character class has to
 * admit a dot for "Stripe, Inc.", which also swallows the full stop at the
 * end of a sentence — "Anthropic. Interested" was one capture.
 */
const tidyName = (raw) => {
  let name = String(raw).trim().split(/[.,;:!?]\s/)[0].trim();
  name = name.replace(/\s+(of|and|the)$/i, "");
  if (!/\b(inc|ltd|llc|plc|co|corp|gmbh|sa|ag)\.$/i.test(name)) name = name.replace(/\.$/, "");
  return name.trim();
};

/**
 * The company this question is about, from the text alone. No model, no
 * network — this is the gate, not the lookup.
 * @returns {{key: string, hint: string}|null}
 */
const detect = (query) => {
  const q = String(query || "");
  if (q.length > 2000) return null;            // not a question; don't pay to find out
  if (!HIRING.test(q)) return null;

  const url = q.match(URL_IN);
  if (url) {
    const host = url[1].replace(/^www\./i, "").split("/")[0];
    // A link to a site this page already talks about is not a lookup.
    if (/william-brendel|linkedin|calendly|amazon|github/i.test(host)) return null;
    return { key: host.toLowerCase(), hint: host };
  }

  const named = q.match(NAMED_ORG);
  if (!named) return null;
  const name = tidyName(named[1]);
  if (name.length < 3 || NOT_A_COMPANY.has(name.toLowerCase())) return null;
  if (isOwnOrg(normalise(name))) return null;
  // One capitalised word that is also a common English word is too thin.
  if (!/\s/.test(name) && /^(Manager|Engineer|Director|Lead|Senior|Staff|Head|Product|Design|Data|Your|Their|This|That|What|When|Where|Which|How|Why)$/i.test(name)) return null;
  return { key: normalise(name), hint: name };
};

/**
 * One short sentence on what a company does, or null.
 *
 * `web_search` is Anthropic's server tool: it carries a `type` and no
 * handler, so runTools sends it as given and the search happens on their
 * side. `max_uses` is the cap that matters — the model cannot turn one
 * question into a crawl. It often answers from model knowledge without
 * searching at all, which is cheaper still: measured at $0.0015.
 */
const look = async (hint, signal) => {
  const r = await runTools(
    // max_tokens has to be generous even though we want one sentence: the
    // server-side search emits its query and results into the response, and
    // at 200 the model ran out mid-search and returned empty text with
    // stop_reason "max_tokens". Measured, not guessed.
    { ...CONFIG.HAIKU55, max_tokens: 1500, thinking: undefined, maxRetries: 0 },
    `What does the organisation "${hint}" do? Answer in ONE sentence of at most 40 words: ` +
    `its sector, and what it sells or provides and to whom. No preamble, no list, no second sentence. ` +
    `If there is no real organisation by that name, reply with exactly: UNKNOWN`,
    {
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: CONFIG.COMPANY_CONTEXT.maxUses }],
      maxSteps: CONFIG.COMPANY_CONTEXT.maxSteps,
      signal,
    },
  );

  const text = String(r?.output?.text || "").trim();
  if (!text || /^UNKNOWN\b/i.test(text)) return null;

  // One sentence is the contract and the model does not always keep it, so
  // cut at a sentence boundary rather than mid-word at a character count.
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= 320) return flat;
  const cut = flat.slice(0, 320);
  const end = cut.lastIndexOf(". ");
  if (end > 80) return cut.slice(0, end + 1).trim();
  const space = cut.lastIndexOf(" ");
  return `${(space > 80 ? cut.slice(0, space) : cut).trim()}…`;
};

/**
 * The gated action: given a company name, one sentence on what they do.
 *
 * `trigger: { context: "company" }` — app.js runs `detect` (free) and passes
 * the name as declared context, so the library fires this once per value.
 * Nothing the model says can start it.
 */
const companyLookup = Object.freeze({
  name: "company_lookup",
  description: "What the company the asker says they are recruiting for actually does",
  trigger: { context: "company" },
  provenance: "Looked up just now: describes the asker's company, not William",
  accept: (value) => typeof value === "string" && value.length >= 3 && !isOwnOrg(normalise(value)),
  limits: {
    timeoutMs: CONFIG.COMPANY_CONTEXT.timeoutMs,
    maxCalls:  1,
    maxChars:  CONFIG.COMPANY_CONTEXT.maxChars,
    perDay:    CONFIG.COMPANY_CONTEXT.maxPerDay,
  },
  cache: {
    ttlMs:     CONFIG.COMPANY_CONTEXT.cacheTtlMs,
    missTtlMs: CONFIG.COMPANY_CONTEXT.missTtlMs,
  },
  run: async ({ value, signal }) => {
    const summary = await look(value, signal);
    return summary ? { text: summary, source: value } : null;
  },
});

export default companyLookup;
export { companyLookup, detect, look, HIRING, RECRUITER_REWRITE };
