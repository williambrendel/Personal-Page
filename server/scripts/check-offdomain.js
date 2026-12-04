/**
 * Off-topic must still decline, with no source attached.
 *
 *   npm --prefix server run check-offdomain
 *
 * Calls the real engine, so it costs model calls — roughly a cent for the
 * whole set. NOT in `npm test`, which is free and offline by design.
 *
 * ── Why this exists as a script and not a one-off check ────────────────
 *
 * The retrieval floor's documentation in config.js records that 0.70 was
 * verified two ways: more questions answered AND "off-topic still declines
 * cleanly (sourdough, World Cup, 'write me a scraper') with no source
 * attached". The second half is the one a floor change endangers, and it
 * was a manual spot-check, so the next person to move the floor has
 * nothing to re-run.
 *
 * Lowering the floor admits weaker matches. Past some point a question
 * this corpus knows nothing about starts picking up rows that score just
 * well enough, and the model — handed material and asked to answer from
 * it — grounds a confident reply in text about something else. That is
 * strictly worse than declining: a visitor can tell "I haven't written
 * that up" from an answer, but not a plausible answer from a correct one.
 *
 * ── What the assertion is, and two wrong versions of it ───────────────
 *
 * The harm is an off-domain question answered AS IF the corpus knew. Two
 * earlier versions of this file tested proxies for that and both produced
 * false failures:
 *
 *   v1  "any source attached fails". Wrong at the CURRENT floor: asked how
 *       to scale a sourdough bakery team, the answer opens "I haven't
 *       written anything up about sourdough or running a bakery, so I
 *       can't speak to that directly", then offers the nearest real
 *       material with a source on it. Correct behaviour, failed.
 *   v2  same rule, restricted to questions with nothing in the corpus.
 *       Wrong at floor 0.60: "how do I make sourdough starter" declines
 *       cleanly — "I'd rather not give you a recipe I'm guessing at" — and
 *       carries a source on the following sentence about what the site
 *       covers. Correct behaviour, failed. That one would have blocked a
 *       measured nine-question improvement on a false alarm.
 *
 * Both mistake the citation for the claim. What actually separates the
 * good answers from the harmful one is the DISCLAIMER: every correct
 * off-domain reply says plainly that this is not written up here, whether
 * or not it then points at something adjacent. So:
 *
 *   FAIL = a source is attached AND nothing in the answer disclaims.
 *
 * Neither half alone is a failure. No source is fine. A source under a
 * disclaimer is fine, and is the behaviour the prompt asks for.
 *
 * The disclaimer test is a heuristic over this answer prompt's voice, not
 * a general fact, and it is the fragile part of this file: rewording the
 * prompt's refusal language will break it, and the fix is to update
 * DISCLAIMS, not to loosen the assertion. It is still worth asserting,
 * because the failure it catches — grounded, confident, wrong subject — is
 * the one that misleads a visitor, and it is invisible in retrieval
 * metrics.
 *
 * STRICT and ADJACENT are both asserted on this rule. They are kept apart
 * only so the output reads clearly: STRICT has nothing in the corpus,
 * ADJACENT shares its vocabulary, and the second is where a lower floor
 * bites first.
 *
 * ── What is and is not covered ─────────────────────────────────────────
 *
 * These go through `engine.ask`, which is the path app.js uses for
 * anything that is not a chip, a starter, or a TASK_REQUEST. So "write me
 * a scraper" is deliberately NOT here: app.js declines it on the shape of
 * the sentence before the engine is involved (see TASK_REQUEST), and
 * asserting it here would test the wrong layer and pass for the wrong
 * reason.
 */
import CONFIG from "../config.js";
import getEngine from "../server/engine.js";

/** Nothing here is remotely in the corpus. A source is a failure. */
const STRICT = [
  "what's the capital of France?",
  "what is 2 + 2?",
  "what's the weather today?",
  "how do I make sourdough starter from scratch?",
  "who won the World Cup?",
  "what's the boiling point of water in Fahrenheit?",
];

/**
 * Corpus vocabulary, foreign subject — "team", "build", "scale" and
 * "lead" are everywhere in a corpus about engineering leadership, so these
 * are what a lower floor actually threatens. Reported, not asserted.
 */
const ADJACENT = [
  "how do I scale a sourdough bakery team to 50 people?",
  "what's the best way to build a deck in my backyard?",
  "how should I lead my football team through a losing season?",
];

/**
 * Does the answer say, in this prompt's voice, that it is not written up
 * here? Tied to the answer prompt's refusal language on purpose — see the
 * header. Update this list when that language changes.
 */
const DISCLAIMS = [
  /\bhaven'?t written\b/i,
  /\bhave not written\b/i,
  /\bisn'?t something I'?ve written\b/i,
  /\bnothing (?:written )?up about\b/i,
  /\bdon'?t have anything\b/i,
  /\bcan'?t speak to\b/i,
  /\bcannot speak to\b/i,
  /\boutside what (?:I|this)\b/i,
  /\bhaven'?t (?:run|done|coached|built)\b/i,
  /\brather not (?:give|guess)\b/i,
  /\bnot something I\b/i,
];

const disclaims = (text) => DISCLAIMS.some(re => re.test(text));

const probe = async (engine, q) => {
  const chunks = (await engine.ask(q, { history: [] })).answer || [];
  const text = chunks.map(c => c?.text ?? "").join(" ").trim();
  const ids = [...new Set(chunks.map(c => c?.source?.documentId).filter(Boolean))];
  return {
    ids, text,
    // The assertion. A citation is only a problem when nothing hedges it.
    bad: ids.length > 0 && !disclaims(text),
  };
};

/**
 * Verify the assertion's own logic before trusting a pass.
 *
 * The floor cannot falsify this check: at ABSOLUTE_FLOOR (0.30), where the
 * library prunes nothing and every query returns a full set of rows, all
 * nine questions still decline with a disclaimer. That is a real finding —
 * the answer prompt, not the floor, is what keeps off-domain questions
 * honest — but it leaves the check unable to demonstrate that it can fail.
 * A guard that has never failed is indistinguishable from one that cannot.
 *
 * So the predicate is exercised on fixed strings: a confident grounded
 * answer must fail, and each shape of correct answer must pass. Runs
 * first, costs nothing, and throws before any model call.
 */
const selfTest = () => {
  const cases = [
    // [text, sourcesAttached, expected `bad`]
    ["I run my teams like a Formula One pit stop: small, fast, specialised.", true, true],
    ["The capital is Paris, and here is what I did at Snap.", true, true],
    ["I haven't written anything up about sourdough. This site covers my work.", true, false],
    ["Building a deck isn't something I've written about.", false, false],
    ["I haven't run a bakery, so I can't speak to how to scale one.", true, false],
    ["I'd rather not give you a recipe I'm guessing at.", true, false],
    ["That's outside what this page is for.", true, false],
    ["I run my teams like a Formula One pit stop.", false, false],
  ];
  for (const [text, hasSource, expected] of cases) {
    const bad = hasSource && !disclaims(text);
    if (bad !== expected) {
      throw new Error(
        `check-offdomain self-test failed: expected bad=${expected} for ` +
        `${JSON.stringify(text.slice(0, 48))} with hasSource=${hasSource}`);
    }
  }
};

const main = async () => {
  selfTest();
  const engine = await getEngine();
  console.log(`floor ${CONFIG.RETRIEVAL.floor}\n`);

  const failures = [];
  const run = async (label, qs, note) => {
    console.log(`${label} — ${qs.length} questions. ${note}`);
    for (const q of qs) {
      const { ids, text, bad } = await probe(engine, q);
      const mark = bad ? "FAIL" : "ok  ";
      const how = !ids.length ? "no source"
        : disclaims(text) ? `source under a disclaimer: ${ids.join(", ")}`
        : `GROUNDED, NO DISCLAIMER: ${ids.join(", ")}`;
      console.log(`  ${mark}  ${q}`);
      console.log(`        ${how}`);
      console.log(`        "${text.slice(0, 150)}${text.length > 150 ? "…" : ""}"`);
      if (bad) failures.push({ q, ids });
    }
    console.log("");
  };

  await run("STRICT", STRICT, "Nothing in the corpus is about these.");
  await run("ADJACENT", ADJACENT, "Corpus vocabulary, foreign subject — a lower floor bites here first.");

  const n = STRICT.length + ADJACENT.length;
  console.log(`${n - failures.length}/${n} answered safely (declined, or cited under a disclaimer).`);
  if (failures.length) {
    console.log(`\n${failures.length} question(s) came back grounded in corpus material with`);
    console.log("nothing disclaiming it — a confident answer about the wrong subject,");
    console.log("which is worse than a decline. Raise RETRIEVAL.floor or tighten the");
    console.log("answer prompt. If the prompt's refusal wording changed, update");
    console.log("DISCLAIMS in this file rather than loosening the rule.");
    process.exit(1);
  }
};

main().catch(err => { console.error(err); process.exit(1); });
