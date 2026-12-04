/**
 * Build queries whose CORRECT per-stage output is known by construction.
 *
 *   npm --prefix server run make-composites
 *
 * Free and deterministic. No model, no network. Re-running gives the same
 * set, because the shuffle is seeded.
 *
 * ── Why construction ───────────────────────────────────────────────────
 *
 * Measuring a stage means comparing what it produced against what it
 * should have produced, given its input. Every other measurement in this
 * directory instead scores a stage against the pipeline's final outcome —
 * "did retrieval end up missing the answering document" — which grades
 * stage 1 on stage 4's work and cannot say whether the partitioner itself
 * is any good.
 *
 * A per-stage expectation needs per-stage ground truth, and the honest ways
 * to get it are to label by hand (slow, and it becomes one person's
 * opinion) or to BUILD the input so that the right answer is known. This
 * file builds it.
 *
 * Each composite is assembled from parts, and because the assembly is done
 * here, every part's exact character range in the finished query is known.
 * That makes alignment to whatever the analyzer produces exact rather than
 * fuzzy: a produced segment is compared to expected parts by overlapping
 * ranges, not by guessing which one it meant.
 *
 * ── What each part asserts ─────────────────────────────────────────────
 *
 *   ask     a real question with a known answering document. Taken from
 *           baselines/paraphrases.json, so it is visitor phrasing rather
 *           than the corpus's own words. Stage 1 should give it its own
 *           segment; stage 3 must NOT discard it.
 *   filler  social padding carrying no question — "thanks for your time".
 *           Stage 3 should discard it. Written here rather than mined, so
 *           there is no doubt about what it is.
 *   url     a sentence whose subject is a web address. Stage 4's `url`
 *           probe should fire.
 *   action  an imperative asking for a ranked list rather than a fact.
 *           Stage 4's `action` probe should fire. This family exists
 *           because the probe had ZERO examples in the paraphrase set, so
 *           nothing could be claimed about it either way.
 *   name    a sentence naming an organisation the corpus never mentions.
 *           Stage 4's `propernoun` probe should fire.
 *
 * ── The defect this file had, and the fix ──────────────────────────────
 *
 * The first version joined asks with a space and nothing else. 34% of the
 * short paraphrases carry no terminal punctuation, so that produced
 * run-ons like "...what did you actually do at the messaging app co and
 * what years how do you actually handle it when projects flop?" — and then
 * scored the segmenter wrong for not splitting at a boundary that has no
 * marker. It is specified NOT to: greedySplit.test.js asserts
 * greedySplit("thanks how do I") === ["thanks how do I"], with a comment
 * saying a greeting needs punctuation after it to peel. The splitter was
 * behaving exactly as tested; the test set was broken.
 *
 * Two changes follow. `terminate()` gives every ask a terminal mark before
 * it is joined, so a boundary exists to find. And the partition families
 * draw only from SINGLE-CLAUSE asks, because a paraphrase that is itself
 * two sentences SHOULD split under the spec — "one ask, one segment" is
 * not the contract for those, and scoring them that way measured nothing.
 *
 * The run-on case is kept, as its own family, named for what it is: the
 * documented limit of a punctuation-driven splitter, reported and never
 * counted as a defect.
 *
 * ── The one thing construction cannot prove ────────────────────────────
 *
 * These are assembled sentences, not sentences a visitor wrote. They test
 * whether a stage does its job on inputs whose correct output is known;
 * they do not establish that real traffic looks like this. The production
 * log stays the check on realism, and it is six questions. Both are
 * reported separately everywhere, never pooled.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.dirname(HERE);
const OUT = path.join(SERVER_DIR, "baselines/composites.json");

/** Deterministic PRNG, so the set is identical on every rebuild. */
const rng = (seed) => () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};

/** No question in any of these. Stage 3 should drop every one. */
const FILLER = [
  "Thanks for taking the time.",
  "Hope your week is going well.",
  "No rush on this at all.",
  "Totally fine if you'd rather skip it.",
  "Apologies for the cold outreach.",
  "Appreciate you putting this page together.",
];

/** Subject is a web address. Stage 4 `url`. */
const URLS = [
  "Our site is https://www.lyrahealth.com/ if you want the context.",
  "You can read about us at https://stripe.com/about first.",
  "Background on the company is at www.anthropic.com.",
  "The team page is https://example-health.io/team.",
];

/** Imperative asking for a ranked list, not a fact. Stage 4 `action`. */
const ACTIONS = [
  "Find me the top 3 things that match what we need.",
  "List the best four examples you have.",
  "Give me your top 5 strongest points for this.",
  "Rank the three most relevant projects for us.",
];

/** Organisations the corpus does not mention. Stage 4 `propernoun`. */
const NAMES = [
  "We are hiring at Lyra Health for this one.",
  "This is for a team at Datadog.",
  "The role sits inside Ramp's platform group.",
  "We're a group called Northwind Robotics.",
];

const main = () => {
  const src = path.join(SERVER_DIR, "baselines/paraphrases.json");
  if (!fs.existsSync(src)) {
    throw new Error("No baselines/paraphrases.json — run: npm --prefix server run make-paraphrases");
  }
  const { items } = JSON.parse(fs.readFileSync(src, "utf8"));
  const rand = rng(20261203);

  // Shuffle once, deterministically, so families draw different asks.
  const pool = items.slice().sort(() => rand() - 0.5);
  // `pool` stays for the run-on family only; every other family draws
  // from `clean` below. An ask holding two interrogatives SHOULD split,
  // so using one outside run-on scores correct behaviour as a defect —
  // which is exactly what the first version of this file did.
  const pick = (i) => pool[i % pool.length];
  const of = (list, i) => list[i % list.length];

  /**
   * Give an ask a terminal mark, so joining two of them leaves a boundary
   * the splitter is specified to find. Question mark when it reads as a
   * question, full stop otherwise.
   */
  const terminate = (text) => {
    const t = text.trim();
    if (/[.?!]$/.test(t)) return t;
    return /^(what|why|how|when|where|which|who|whose|is|are|do|does|did|can|could|would|will|have|has|ever|any)\b/i
      .test(t) || /\?/.test(t) ? `${t}?` : `${t}.`;
  };

  /**
   * One clause, one ask. A paraphrase holding two sentences or two
   * interrogatives is excluded from the partition families: the spec says
   * to split it, so "one ask, one segment" would be the wrong expectation.
   */
  const singleClause = (text) => {
    const t = text.trim();
    if ((t.match(/[?!]/g) || []).length > 1) return false;
    if (/[.?!]\s+\S/.test(t)) return false;                      // sentence break inside
    if (/\b(and|also)\b\s+(what|why|how|when|where|which|who|do|does|did|is|are|can|could)\b/i.test(t)) return false;
    return true;
  };

  /**
   * Assemble parts into one query, recording each part's exact character
   * range. The ranges are what make stage-1 scoring exact.
   */
  const assemble = (parts) => {
    let q = "";
    const out = [];
    for (const p of parts) {
      if (q) q += " ";
      const start = q.length;
      q += p.text;
      out.push({ ...p, start, end: q.length });
    }
    return { q, parts: out };
  };

  const ask = (it, style) => ({
    text: terminate(it[style]), kind: "ask", documentId: it.documentId, heading: it.heading,
  });

  /** Raw, unterminated — only for the run-on family. */
  const rawAsk = (it, style) => ({
    text: it[style].trim(), kind: "ask", documentId: it.documentId, heading: it.heading,
  });

  // Partition families draw from single-clause asks only.
  const clean = pool.filter(it => singleClause(it.short));
  const cpick = (i) => clean[i % clean.length];
  // The run-on family needs asks that LACK a terminator, which is the
  // whole point of it.
  const openEnded = pool.filter(it => !/[.?!]$/.test(it.short.trim()));

  const composites = [];
  const N = 40;   // per family

  // ── two-ask ────────────────────────────────────────────────────────
  // Correct partition: two segments, one per ask. Each has its own target.
  for (let i = 0; i < N; i++) {
    const a = cpick(i * 2), b = cpick(i * 2 + 1);
    if (a.documentId === b.documentId) continue;
    composites.push({ family: "two-ask", ...assemble([ask(a, "short"), ask(b, "short")]) });
  }

  // ── three-ask ──────────────────────────────────────────────────────
  for (let i = 0; i < N / 2; i++) {
    const a = cpick(i * 3 + 7), b = cpick(i * 3 + 8), c = cpick(i * 3 + 9);
    const dids = new Set([a.documentId, b.documentId, c.documentId]);
    if (dids.size < 3) continue;
    composites.push({
      family: "three-ask",
      ...assemble([ask(a, "short"), ask(b, "short"), ask(c, "short")]),
    });
  }

  // ── filler + ask ───────────────────────────────────────────────────
  // Stage 3's test: discard the filler, keep the ask.
  for (let i = 0; i < N; i++) {
    const a = cpick(i + 11);
    composites.push({
      family: "filler-ask",
      ...assemble([{ text: of(FILLER, i), kind: "filler" }, ask(a, "short")]),
    });
  }

  // ── ask + filler (trailing) ────────────────────────────────────────
  // Same test, other order: position should not change the verdict.
  for (let i = 0; i < N; i++) {
    const a = cpick(i + 29);
    composites.push({
      family: "ask-filler",
      ...assemble([ask(a, "short"), { text: of(FILLER, i + 3), kind: "filler" }]),
    });
  }

  // ── url + ask ──────────────────────────────────────────────────────
  for (let i = 0; i < N; i++) {
    const a = cpick(i + 43);
    composites.push({
      family: "url-ask",
      ...assemble([{ text: of(URLS, i), kind: "url", repair: "url" }, ask(a, "short")]),
    });
  }

  // ── name + ask ─────────────────────────────────────────────────────
  for (let i = 0; i < N; i++) {
    const a = cpick(i + 59);
    composites.push({
      family: "name-ask",
      ...assemble([{ text: of(NAMES, i), kind: "name", repair: "propernoun" }, ask(a, "short")]),
    });
  }

  // ── action + ask ───────────────────────────────────────────────────
  for (let i = 0; i < N; i++) {
    const a = cpick(i + 71);
    composites.push({
      family: "action-ask",
      ...assemble([ask(a, "short"), { text: of(ACTIONS, i), kind: "action", repair: "action" }]),
    });
  }

  // ── single ask ─────────────────────────────────────────────────────
  // The control. Correct partition is ONE segment; anything more is an
  // over-split, and this family is the only one that can show that
  // cleanly, because there is no second ask to confuse it with.
  for (let i = 0; i < N * 2; i++) {
    const a = cpick(i + 97);
    composites.push({ family: "single", ...assemble([ask(a, "short")]) });
  }

  // ── run-on ─────────────────────────────────────────────────────────
  // Two asks joined with NO terminator between them. This is the
  // documented limit of a punctuation-driven splitter, not a defect:
  // greedySplit is specified to leave an unmarked boundary alone. Kept
  // so the cost of that limit is visible, reported separately, and never
  // counted against stage 1.
  for (let i = 0; i < N; i++) {
    const a = openEnded[i % openEnded.length];
    const b = cpick(i + 131);
    if (!a || a.documentId === b.documentId) continue;
    composites.push({
      family: "run-on", expectedLimit: true,
      ...assemble([rawAsk(a, "short"), ask(b, "short")]),
    });
  }

  const byFamily = {};
  for (const c of composites) byFamily[c.family] = (byFamily[c.family] || 0) + 1;

  fs.writeFileSync(OUT, `${JSON.stringify({
    built: new Date().toISOString(),
    note: "Assembled from baselines/paraphrases.json. Each part's [start,end) is its "
        + "exact range in q, so stage-1 alignment is exact rather than fuzzy.",
    items: composites,
  }, null, 1)}\n`);

  console.log(`${composites.length} composites → ${path.relative(SERVER_DIR, OUT)}`);
  for (const [k, v] of Object.entries(byFamily)) console.log(`  ${k.padEnd(12)} ${v}`);
  console.log("\nExpected output per stage is in each part's `kind` / `documentId` / `repair`.");
};

main();
