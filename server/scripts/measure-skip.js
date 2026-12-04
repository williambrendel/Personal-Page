/**
 * The CONVERSATIONAL skip rule, measured on margin instead of score alone.
 *
 *   npm --prefix server run measure-skip
 *
 * Free. No model calls, no network.
 *
 * ── The bug this exists to size ─────────────────────────────────────────
 *
 * `shouldSearchSegment` in actions/query/index.js skips retrieval for a
 * segment the classifier labels CONVERSATIONAL with a score at or above
 * SEGMENT_SKIP_CONFIDENCE_THRESHOLD (0.7). Its own doc comment says the
 * gate is there because a CONVERSATIONAL win can come from "weak signal
 * or thin margin" — but the implementation only tests the absolute score.
 * Margin is never computed, so a 0.76-vs-0.71 near-tie is treated as
 * confidence and the segment is dropped unsearched.
 *
 * The case that found it:
 *
 *   "Introduce yourself in one minute."
 *     CONVERSATIONAL 0.7597, TECHNICAL 0.7073 — margin 0.052
 *     skipped, 0 rows, even at ABSOLUTE_FLOOR (0.30)
 *     yet it scores 0.940 against its own heading in logistics/intro.md
 *
 * Two controls say it is the wording and not the question:
 *
 *   "Tell me about yourself in one minute."    TECHNICAL, 12 rows
 *   "Can you introduce yourself in one minute?"        12 rows at 0.906
 *
 * The second is the sharp one: it retrieves fine at a LOWER top1 than the
 * failing query. So nothing about retrieval is marginal here. The segment
 * is thrown away before retrieval runs, on a label the classifier was not
 * actually confident about.
 *
 * ── Why this is measured separately from measure-segments ───────────────
 *
 * measure-segments already searches the skipped segments and reports what
 * they would have scored, and on its 346-query battery the live rule drops
 * 12/569 segments and loses exactly one at the 0.85 bar. That is the right
 * answer to "is the rule broadly broken" — it is not — and it is the
 * reason this is a correctness fix rather than a retuning.
 *
 * But that battery has no greeting-shaped substantive questions in it, so
 * it cannot see the failure mode: an opener whose phrasing reads social
 * ("introduce yourself", "say hi and tell me") while the question under it
 * is answerable from the corpus. Those are the queries a visitor actually
 * opens with. This script supplies them.
 *
 * ── The rule being tested ───────────────────────────────────────────────
 *
 * Candidate: skip only when the CONVERSATIONAL score clears the absolute
 * bar AND beats the runner-up label by a margin. The absolute half is kept
 * exactly as it is — this adds a condition, it does not relax one, so no
 * segment that searches today stops searching.
 *
 * ── Reading the output ──────────────────────────────────────────────────
 *
 * Two error types, and they are not symmetric:
 *
 *   LOST      a segment with corpus material was skipped. Silent: the
 *             visitor gets a greeting template where an answer existed.
 *   WASTED    a true greeting was searched anyway. Costs one dot product
 *             over a few hundred vectors and returns nothing above floor,
 *             so the answer is unchanged.
 *
 * LOST is a wrong answer, WASTED is a rounding error on a free operation.
 * A rule that trades several WASTED for one LOST is winning.
 */
import CONFIG from "../config.js";

// AFTER config, which sets XENOVA_CACHE_DIR.
import { ready as runtimeReady } from "@williambrendel/llms/src/xenova/env.js";
import VectorStore from "@williambrendel/llms/src/VectorStore/index.js";
import SectionResolver from "@williambrendel/llms/src/actions/query/SectionResolver.js";
import buildAnalyze from "@williambrendel/llms/src/xenova/buildAnalyzeQuery/index.js";
import prewarm from "@williambrendel/llms/src/xenova/prewarm.js";
import search from "@williambrendel/llms/src/VectorStore/search.js";
import { shouldSearchSegment } from "@williambrendel/llms/src/actions/query/index.js";

import { load, PRODUCTION, OFF_DOMAIN } from "./eval-dataset.js";

/** measure-segments' bar: this segment found its answer. */
const RESOLVED = 0.85;

/**
 * Greeting-shaped, substantive. Every one of these has material in the
 * corpus; a skip on any of them is a silent wrong answer. The list leans
 * on "introduce", "say hi", "quick hello" on purpose — that vocabulary is
 * what pulls the CONVERSATIONAL score up without making the question
 * social.
 */
const SUBSTANTIVE = [
  "Introduce yourself in one minute.",
  "Introduce yourself.",
  "Can you introduce yourself in one minute?",
  "Tell me about yourself in one minute.",
  "Hi, introduce yourself please.",
  "Say hello and tell me what you do.",
  "Hi there — who are you and what do you do?",
  "Quick hello, then tell me about your background.",
  "Introduce yourself the way you would at the start of an interview.",
  "Give me your intro.",
  "Walk me through who you are.",
  "Hey, what should I know about you?",
];

/**
 * True greetings and pleasantries. Nothing in the corpus answers these,
 * and the greeting template is the correct response. A search here is
 * WASTED, which is the cost side of the trade.
 */
const SOCIAL = [
  "hello",
  "hi",
  "hey there",
  "good morning",
  "how are you?",
  "how's it going?",
  "thanks!",
  "thank you so much",
  "nice to meet you",
  "ok cool",
  "got it, thanks",
  "have a good one",
  "bye",
  "that's all, cheers",
];

/** Margins to sweep. 0 reproduces the live rule exactly. */
const MARGINS = [0, 0.05, 0.08, 0.10, 0.15, 0.20];

const build = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store, resolver] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });
  return { store, resolver, analyzeQuery };
};

/** Runner-up label and score, so the margin is a real comparison. */
const runnerUp = (scores) => {
  const entries = Object.entries(scores || {})
    .filter(([label]) => label !== "CONVERSATIONAL")
    .sort((a, b) => b[1] - a[1]);
  return entries.length ? { label: entries[0][0], score: entries[0][1] } : null;
};

/**
 * The candidate predicate. Same absolute bar, plus a margin condition.
 * Returns true when the segment should be SEARCHED.
 */
const shouldSearchWithMargin = (seg, margin) => {
  if (!seg.classification) return true;
  const { label, scores } = seg.classification;
  if (label !== "CONVERSATIONAL") return true;
  if (!scores || typeof scores.CONVERSATIONAL !== "number") return true;
  if (scores.CONVERSATIONAL < 0.7) return true;
  const up = runnerUp(scores);
  if (!up) return false;
  return (scores.CONVERSATIONAL - up.score) < margin;
};

const main = async () => {
  const { store, analyzeQuery } = await build();

  // Collect every segment of every query, with what it would have scored.
  const rows = [];
  const queries = [];
  const collect = async (q, kind) => {
    const analysis = await analyzeQuery(q);
    // Path 1 in index.js: a PURE greeting has no segments at all and
    // returns a template before shouldSearchSegment is consulted. So the
    // skip rule is not what protects greetings, and a greeting that takes
    // this path cannot be WASTED no matter what margin is chosen.
    queries.push({
      q, kind,
      segments: analysis.segments.length,
      greeting: Boolean(analysis.greeting),
      fastPath: analysis.segments.length === 0 && Boolean(analysis.greeting),
    });
    for (const seg of analysis.segments) {
      const hits = seg.vec ? await search(store, seg.vec, CONFIG.RETRIEVAL) : [];
      const scores = seg.classification?.scores ?? null;
      const up = runnerUp(scores);
      const conv = scores?.CONVERSATIONAL ?? null;
      rows.push({
        q, kind,
        text: seg.text ?? "",
        label: seg.classification?.label ?? null,
        conv,
        upLabel: up?.label ?? null,
        upScore: up?.score ?? null,
        margin: conv !== null && up ? conv - up.score : null,
        rows: hits.length,
        top1: hits[0]?.score ?? 0,
        liveSearches: shouldSearchSegment(seg),
        seg,
      });
    }
  };

  for (const q of SUBSTANTIVE) await collect(q, "substantive");
  for (const q of SOCIAL) await collect(q, "social");

  // ── The failure, in detail ──────────────────────────────────────────
  console.log("SKIPPED TODAY but has corpus material\n");
  const lost = rows.filter(r => r.kind === "substantive" && !r.liveSearches
    && r.top1 >= CONFIG.RETRIEVAL.floor);
  if (!lost.length) console.log("  none\n");
  for (const r of lost) {
    console.log(`  top1 ${r.top1.toFixed(3)}  CONV ${r.conv.toFixed(4)} vs ` +
      `${r.upLabel} ${r.upScore.toFixed(4)}  margin ${r.margin.toFixed(4)}`);
    console.log(`        "${r.text.slice(0, 68)}"`);
  }
  console.log("");

  // ── Who even reaches the rule ────────────────────────────────────────
  console.log("WHO REACHES THE RULE — the fast path takes the pure greetings\n");
  for (const kind of ["social", "substantive"]) {
    const qs = queries.filter(x => x.kind === kind);
    const fast = qs.filter(x => x.fastPath);
    console.log(`  ${kind.padEnd(12)} ${qs.length} queries, ` +
      `${fast.length} take the greeting fast path, ` +
      `${qs.length - fast.length} reach shouldSearchSegment`);
  }
  console.log("");

  // ── The sweep ───────────────────────────────────────────────────────
  // Two bars, because they answer different questions. RESOLVED (0.85) is
  // "this segment found its answer". The retrieval floor is "rows come
  // back at all", which is the bar that matters for a silent loss: below
  // floor the segment contributes nothing either way, above it the answer
  // would have been grounded in real material.
  const floor = CONFIG.RETRIEVAL.floor;
  const fastPathQs = new Set(queries.filter(x => x.fastPath).map(x => x.q));
  console.log("RULE SWEEP — margin 0 is the live rule\n");
  console.log(`  margin   LOST@floor(${floor})   LOST@0.85   WASTED (social, searched)`);
  for (const m of MARGINS) {
    // LOST counts SUBSTANTIVE segments only. A social segment that scores
    // above floor — "how are you?" hits 0.728 — is a spurious match, and
    // skipping it is the rule working, not a loss. Counting those as lost
    // was the first version of this metric and it inverted the trade.
    const skipped = rows.filter(r =>
      r.kind === "substantive" && !shouldSearchWithMargin(r.seg, m));
    const lFloor = skipped.filter(r => r.top1 >= floor).length;
    const lRes = skipped.filter(r => r.top1 >= RESOLVED).length;
    // A social query on the fast path never reaches the rule, so it cannot
    // be wasted. Counting it would overstate the cost of every margin.
    const social = rows.filter(r => r.kind === "social" && !fastPathQs.has(r.q));
    const w = social.filter(r => shouldSearchWithMargin(r.seg, m)).length;
    const flag = m === 0 ? "  <- live" : "";
    console.log(`   ${m.toFixed(2)}        ${String(lFloor).padStart(2)}` +
      `             ${String(lRes).padStart(2)}         ` +
      `${String(w).padStart(2)}/${social.length}${flag}`);
  }
  console.log("");

  // ── The social segments, with the margin that decides each ──────────
  // Picking a margin means reading this list: every social segment whose
  // margin is BELOW the chosen value starts getting searched.
  console.log("SOCIAL SEGMENTS by margin — the cost side, itemised\n");
  const socialRows = rows
    .filter(r => r.kind === "social" && !fastPathQs.has(r.q) && r.margin !== null)
    .sort((a, b) => a.margin - b.margin);
  for (const r of socialRows) {
    console.log(`  margin ${r.margin.toFixed(4)}  CONV ${r.conv.toFixed(4)}  ` +
      `top1 ${r.top1.toFixed(3)}  ${String(r.rows).padStart(2)} rows  "${r.text.slice(0, 32)}"`);
  }
  console.log("");

  // ── What a search on a true greeting actually returns ───────────────
  console.log("WASTED, priced — what the social segments score if searched\n");
  const social = rows.filter(r => r.kind === "social");
  const above = social.filter(r => r.top1 >= CONFIG.RETRIEVAL.floor);
  console.log(`  ${social.length} social segments, ` +
    `${above.length} score at or above the retrieval floor ` +
    `(${CONFIG.RETRIEVAL.floor})`);
  const worst = social.slice().sort((a, b) => b.top1 - a.top1).slice(0, 5);
  for (const r of worst) {
    console.log(`    top1 ${r.top1.toFixed(3)}  ${r.rows} rows  "${r.text.slice(0, 44)}"`);
  }
  console.log("");

  // ── Blast radius on the full battery ────────────────────────────────
  // The focused battery above says the margin fixes the bug. This says
  // what else it moves. Only skip -> search transitions are possible —
  // the rule adds a condition for skipping, so nothing that searches
  // today can stop. The question is whether any of the newly searched
  // segments are off-domain, because those are the ones a lower
  // effective gate could let pick up spurious rows.
  const { paraphrases, headings } = load();
  const battery = [
    ...headings.map(x => ({ q: x.q, set: "headings" })),
    ...paraphrases.map(x => ({ q: x.q, set: "paraphrases" })),
    ...PRODUCTION.map(q => ({ q: typeof q === "string" ? q : q.q, set: "production" })),
    ...OFF_DOMAIN.map(q => ({ q: typeof q === "string" ? q : q.q, set: "offdomain" })),
  ];

  const MARGIN = 0.15;
  const moved = [];
  let segTotal = 0;
  for (const item of battery) {
    const analysis = await analyzeQuery(item.q);
    for (const seg of analysis.segments) {
      segTotal++;
      const liveSearch = shouldSearchSegment(seg);
      const newSearch = shouldSearchWithMargin(seg, MARGIN);
      if (liveSearch === newSearch) continue;
      const hits = seg.vec ? await search(store, seg.vec, CONFIG.RETRIEVAL) : [];
      moved.push({
        set: item.set, q: item.q, text: seg.text ?? "",
        conv: seg.classification?.scores?.CONVERSATIONAL ?? null,
        rows: hits.length, top1: hits[0]?.score ?? 0,
      });
    }
  }

  console.log(`BLAST RADIUS at margin ${MARGIN} — ${battery.length} queries, ${segTotal} segments\n`);
  console.log(`  ${moved.length} segments change from skip to search ` +
    `(${(100 * moved.length / segTotal).toFixed(2)}%)`);
  const bySet = {};
  for (const m of moved) bySet[m.set] = (bySet[m.set] || 0) + 1;
  for (const [k, v] of Object.entries(bySet)) console.log(`    ${k.padEnd(12)} ${v}`);
  const withRows = moved.filter(m => m.rows > 0);
  console.log(`  of those, ${withRows.length} return any rows above floor`);
  const offd = moved.filter(m => m.set === "offdomain" && m.rows > 0);
  console.log(`  off-domain segments that start returning rows: ${offd.length}`);
  for (const m of offd) {
    console.log(`    top1 ${m.top1.toFixed(3)}  ${m.rows} rows  "${m.text.slice(0, 44)}"`);
  }
  console.log("");

  // ── Per-query verdict, the thing a visitor experiences ──────────────
  console.log("PER QUERY — substantive openers\n");
  for (const q of SUBSTANTIVE) {
    const segs = rows.filter(r => r.q === q);
    const liveAny = segs.some(r => r.liveSearches);
    const best = Math.max(...segs.map(r => r.top1));
    const mark = liveAny ? "ok     " : "SKIPPED";
    console.log(`  ${mark}  best ${best.toFixed(3)}  ${q}`);
  }
};

main().catch(err => { console.error(err); process.exit(1); });
