/**
 * Should the rewrite be generic, or grounded in the company we looked up?
 *
 *   npm --prefix server run measure-steer
 *
 * One web search per distinct company (3 across the production set),
 * cached. Retrieval after that is free. Under a nickel.
 *
 * ── The question ────────────────────────────────────────────────────────
 *
 * Today one fixed string is appended to every hiring question:
 *
 *   "What should a recruiter know about you? Why are you a fit for a
 *    manager role?"
 *
 * `measure-gates` showed what that costs: it floods retrieval to the
 * 12-row cap on every question it touches, and on 20 of 71 real questions
 * the flood pushes the answering document off the bottom — recall 78.9%
 * without it, 52.1% with it. Its own best hit is `background|this_page` at
 * 0.799, the page's description of itself, and that is the top row handed
 * to the model on all four production recruiter questions.
 *
 * The reason is visible once you look at the string: it is about being a
 * candidate in the abstract. This corpus is not about being a candidate.
 * It is answers about things he worked on. So a generic question about
 * fit matches the documents that talk about the page and about looking for
 * a role, and misses every document that contains actual work.
 *
 * Meanwhile the lookup already knows what sector the asker is in — one
 * sentence, already paid for, already in hand before retrieval runs. If
 * the rewrite names that sector, it asks about work in a field the corpus
 * has real material on, and should land on that material instead.
 *
 * ── The variants ────────────────────────────────────────────────────────
 *
 *   typed      as the visitor wrote it. The control.
 *   generic    + today's fixed string.
 *   sector     + a question naming the sector, asking what he WORKED ON.
 *   fit        + a question naming the sector, asking whether he FITS.
 *   field      + the same question at the BROADEST field term. The one
 *              that separates "the idea is wrong" from "the word was".
 *   corpus     + the headings of the sections nearest the field question.
 *              Not a question a model wrote — questions the author
 *              already wrote, picked by what the company does.
 *
 * `fit` is in here to separate two things that would otherwise be
 * confounded: whether grounding helps because it names the sector, or
 * because it asks about work rather than about fit. Dropping it would
 * leave the finding ambiguous, and the existing COMPANY_STEER prototype
 * generates something closer to `fit` than to `sector`, so the difference
 * decides whether that prototype is the right shape.
 *
 * ── What is reported ────────────────────────────────────────────────────
 *
 * The production queries have no target document — they are real messages,
 * nobody wrote down the right answer. So this does not score recall. It
 * prints the ranked documents each variant retrieves and marks which are
 * about the sector in question, because the claim being tested is about
 * WHICH material surfaces, and that is readable directly.
 *
 * The one number that is a number: whether `background|this_page` still
 * owns the top row.
 *
 * ── Why `corpus` is in here ─────────────────────────────────────────────
 *
 * `sector` and `fit` both ask a model to phrase the rewrite, and both
 * phrase it at the level of the sector: "work in mental health care".
 * Nothing in this corpus is written at that level. The healthcare material
 * is `stories|heali_letting_someone_go`, `logistics|why_i_left_iscribehealth`
 * — specific events, headed by specific questions. An embedding does not
 * bridge "mental health care" to "Heali" unless some document says so.
 *
 * So `corpus` inverts the direction. Instead of asking what to say about
 * the sector, it asks which questions this corpus already answers that are
 * nearest to what the company does, and appends those. The author wrote
 * them; every one has an answer behind it by construction. That is the
 * same reasoning follow-up chips use (see server/starters.js) applied to
 * the query instead of the reply.
 *
 * Read `corpus` knowing what it cannot help doing: the text it appends IS
 * corpus headings, so it matches its own sections at 0.96 and fills the
 * cap with whatever it picked. A good pick retrieves beautifully and a bad
 * one retrieves confidently. Judge it on the pick, not the scores.
 *
 * ── Why `field` exists, and what it is testing ──────────────────────────
 *
 * Probed directly against this corpus, at the floor the answer call uses:
 *
 *   "mental health care"                       0 rows
 *   "What have you worked on in healthcare?"  12 rows, iscribe_turnaround .764
 *   "What did you build at Heali?"             heali_nutrition_engine .965
 *   "digital health products you have shipped" heali_ai .721
 *
 * The material is there and it is reachable. It is not reachable by the
 * web's name for the sector. Lyra is described everywhere as mental health
 * care; this corpus says healthcare, and the two are 0.06 apart in a space
 * where the floor is 0.68. So the grounding has to be in the intersection
 * of what the company does and what the corpus says, not in what a search
 * result calls the industry — and `field` versus `sector` is the whole of
 * that difference, one word apart, measured rather than argued.
 */
import fs from "node:fs";
import path from "node:path";

import CONFIG from "../config.js";

// AFTER config, which sets XENOVA_CACHE_DIR.
import { ready as runtimeReady } from "@williambrendel/llms/src/xenova/env.js";
import VectorStore from "@williambrendel/llms/src/VectorStore/index.js";
import SectionResolver from "@williambrendel/llms/src/actions/query/SectionResolver.js";
import buildAnalyze from "@williambrendel/llms/src/xenova/buildAnalyzeQuery/index.js";
import prewarm from "@williambrendel/llms/src/xenova/prewarm.js";
import { retrieve } from "@williambrendel/llms/src/actions/query/index.js";
import { MAX_OUTPUT_ROWS, ABSOLUTE_FLOOR } from "@williambrendel/llms/src/VectorStore/constants.js";
import runTools from "@williambrendel/llms/src/claude/tools.js";

import { detect, RECRUITER_REWRITE } from "../server/company-context.js";
import { build as buildStarters } from "../server/starters.js";
import { PRODUCTION, SERVER_DIR } from "./eval-dataset.js";

const SECTORS = path.join(SERVER_DIR, "baselines/steer-sectors.json");

/**
 * The lookup, asked for one more thing: the sector as a plain noun phrase.
 *
 * Deliberately NOT asked to write the question. A model writing the whole
 * rewrite varies run to run and there is no way to tell a bad run from a
 * bad design. Asked for the fact, with the shape supplied by a template
 * here, the comparison below is about the shape — which is the thing in
 * question — and the fact is the part a search engine is actually for.
 *
 * Measured in the script rather than added to company-context.js on
 * purpose: if it does not win there is nothing to promote.
 */
const sectorOf = async (hint, attempt = 0) => {
  const r = await runTools(
    { ...CONFIG.HAIKU55, max_tokens: 1500, thinking: undefined, maxRetries: 0 },
    `What does the organisation "${hint}" do? Reply with exactly two lines, nothing else.\n` +
    `SUMMARY: one sentence, at most 40 words — its sector, and what it sells or provides and to whom.\n` +
    `SECTOR: the field it operates in, as a plain noun phrase of at most 5 words, in the words an ` +
    `outsider would use — "mental health care", "payments infrastructure", "online advertising". ` +
    `Not the organisation's name, not a sentence.\n` +
    `FIELD: the BROADEST single word for that industry — "healthcare", "finance", "advertising", ` +
    `"education", "logistics". One word. Not the sector phrase again.\n` +
    `If there is no real organisation by that name, reply with exactly: UNKNOWN`,
    {
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: CONFIG.COMPANY_CONTEXT.maxUses }],
      maxSteps: CONFIG.COMPANY_CONTEXT.maxSteps,
    },
  );
  const text = String(r?.output?.text ?? "").trim();
  if (!text || /^UNKNOWN$/im.test(text)) return null;
  const summary = text.match(/^\s*SUMMARY:\s*(.+)$/im)?.[1]?.trim() ?? null;
  const sector = text.match(/^\s*SECTOR:\s*(.+)$/im)?.[1]?.trim() ?? null;
  const field = text.match(/^\s*FIELD:\s*(.+)$/im)?.[1]?.trim() ?? null;
  // These join an embedding, so anything that is not a short plain phrase
  // is dropped rather than repaired.
  const ok = (v, max) => v && v.length <= max && !/[<>{}|`"]|https?:/i.test(v)
    ? v.replace(/\.$/, "").trim()
    : null;
  const out = { summary, sector: ok(sector, 48), field: ok(field, 24), raw: text };

  // One retry when a label is missing.
  //
  // First run: three labels asked for, and the model produced all three
  // for Stripe and none for either Lyra — it answered the SUMMARY and
  // stopped. A variant that is null for four of six questions is not a
  // measurement of the variant, it is a measurement of format compliance,
  // and the two would have been reported as one.
  //
  // The retry drops the search (the facts are already in `summary`) and
  // asks only for the two labels, which is the shape it keeps. `raw` is
  // kept either way so the next person can see what it said rather than
  // guessing from a null.
  if ((!out.sector || !out.field) && attempt === 0) {
    const again = await runTools(
      { ...CONFIG.HAIKU55, max_tokens: 300, thinking: undefined, maxRetries: 0 },
      `Here is a description of an organisation:\n\n${summary || text}\n\n` +
      `Reply with exactly these two lines and nothing else:\n` +
      `SECTOR: the field it operates in, a plain noun phrase of at most 5 words.\n` +
      `FIELD: the broadest single word for that industry — "healthcare", "finance", ` +
      `"advertising", "education", "logistics", "security".`,
      { maxSteps: 1 },
    );
    const t2 = String(again?.output?.text ?? "").trim();
    out.sector = out.sector || ok(t2.match(/^\s*SECTOR:\s*(.+)$/im)?.[1]?.trim(), 48);
    out.field = out.field || ok(t2.match(/^\s*FIELD:\s*(.+)$/im)?.[1]?.trim(), 24);
    out.retried = true;
    out.raw2 = t2;
  }
  return out;
};

/** Terminate before appending, the same way llms' engine does. */
const join = (q, extra) => {
  const t = q.replace(/[\s,;:]+$/, "");
  const ended = /[.!?…]["'”’)\]]*$/.test(t);
  return `${ended ? t : `${t}.`} ${extra}`;
};

/** One template, three terms, so the term is the only thing that varies. */
const worked = (term) => `What have you worked on in ${term} that you would highlight to a recruiter?`;

const VARIANTS = (sector, field, corpusAsk) => ({
  typed:   null,
  generic: RECRUITER_REWRITE,
  sector:  sector ? worked(sector) : null,
  fit:     sector ? `Why are you a fit for a ${sector} company? What is your experience in ${sector}?` : null,
  field:   field ? worked(field) : null,
  // Both, to answer the question the others leave open: once the grounded
  // question is in the query, does the generic one still earn its place,
  // or is it only taking slots under the cap?
  both:    field ? `${worked(field)} ${RECRUITER_REWRITE}` : null,
  corpus:  corpusAsk || null,
});

const ORDER = ["typed", "generic", "sector", "fit", "field", "both", "corpus"];

/**
 * Is this document about the sector the asker is hiring for?
 *
 * A keyword test over documentIds, which is crude, and it is reported
 * rather than asserted for that reason. It exists because "which material
 * surfaced" is the claim, and reading four ranked lists per question
 * without a marker is how you talk yourself into seeing a pattern.
 */
const HEALTH = /heali|iscribe|health/i;
const WORK = /^(stories|career)\|/;
const mark = (id, health) =>
  `${health && HEALTH.test(id) ? "H" : " "}${WORK.test(id) ? "W" : " "}`;

const main = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store, resolver, starters] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
    buildStarters(),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  /**
   * `floor` is overridable because the two uses want different things.
   *
   * For the variants it must be CONFIG.RETRIEVAL.floor: that is the bar
   * the answer call's rows actually clear, and measuring against anything
   * else measures a system nobody runs.
   *
   * For the inner pick that `corpus` does, it must not be. The company
   * sentence is declarative and this corpus is questions, so at 0.68 it
   * retrieves literally nothing — measured, and the same effect
   * company-context.js records when it tried appending that sentence to
   * the query. But `corpus` does not need the sentence's hits to be good
   * enough to show anyone; it needs them ranked, so it can ask which of
   * the author's own questions sit nearest. A floor is a quality bar on
   * what the model may see, not a ranking function.
   */
  const search = async (q, floor = CONFIG.RETRIEVAL.floor) => {
    const a = await analyzeQuery(q);
    if (!a.segments.length) return { rows: 0, ids: [], top: null, top1: 0, ranges: [] };
    const { results } = await retrieve({
      analysis: a, store, resolver,
      searchOptions: { ...CONFIG.RETRIEVAL, floor }, maxOutputRows: MAX_OUTPUT_ROWS,
    });
    return {
      rows: results.length,
      ids: results.map(r => r.documentId),
      ranges: results.map(r => r.range),
      top: results[0]?.documentId ?? null,
      top1: results[0]?.score ?? 0,
    };
  };

  const cache = fs.existsSync(SECTORS) ? JSON.parse(fs.readFileSync(SECTORS, "utf8")) : {};
  let spent = 0;
  const out = [];

  for (const { q } of PRODUCTION) {
    const found = detect(q);
    if (found && !(found.key in cache)) {
      cache[found.key] = await sectorOf(found.hint);
      spent++;
    }
    const looked = found ? cache[found.key] : null;
    const sector = looked?.sector ?? null;

    // `corpus`: let the company sentence pick which of the author's own
    // questions to ask. Search on the sentence, take what it cites, and
    // ask for the headings beside that material — the same call the reply
    // uses for follow-up chips, so every one of them has an answer.
    let corpusAsk = null;
    let picked = [];
    if (looked?.field) {
      // Picked with the FIELD question, not the company sentence. The
      // sentence is declarative and retrieves nothing here, which is the
      // first thing this variant got wrong.
      const near = await search(worked(looked.field), ABSOLUTE_FLOOR);
      picked = starters.followUpsFor(
        near.ids.slice(0, 4).map((documentId, i) => ({ documentId, range: near.ranges[i] })), [q],
      ).slice(0, 3);
      if (picked.length) corpusAsk = picked.join(" ");
    }

    const variants = VARIANTS(sector, looked?.field ?? null, corpusAsk);
    const got = {};
    for (const [name, extra] of Object.entries(variants)) {
      got[name] = extra === null && name !== "typed" ? null : await search(extra ? join(q, extra) : q);
    }
    out.push({ q, found, looked, sector, variants, got, picked });
  }
  if (spent) fs.writeFileSync(SECTORS, `${JSON.stringify(cache, null, 1)}\n`);

  // ── Report ────────────────────────────────────────────────────────────
  const health = (sector) => /health|mental|clinic|medic|patient|therapy/i.test(sector || "");

  for (const r of out) {
    console.log(`\n${"═".repeat(94)}`);
    console.log(r.q);
    console.log(`\n  extracted: ${r.found ? r.found.hint : "no organisation named"}` +
                `   sector: ${r.sector ?? "—"}   field: ${r.looked?.field ?? "—"}`);
    if (r.looked?.summary) console.log(`  looked up: ${r.looked.summary}`);

    for (const name of ORDER) {
      const g = r.got[name];
      console.log(`\n  ${name.toUpperCase()}`);
      if (!g) {
        console.log(name === "corpus"
          ? "    (the company sentence picked no corpus question)"
          : "    (no sector, variant not applicable)");
        continue;
      }
      if (r.variants[name]) console.log(`    + "${r.variants[name]}"`);
      console.log(`    ${g.rows} rows, top ${g.top ?? "none"} @ ${g.top1.toFixed(3)}` +
                  `${g.rows === MAX_OUTPUT_ROWS ? "   (at the cap)" : ""}`);
      const h = health(r.sector);
      console.log(`    ${g.ids.map(id => `${mark(id, h)} ${id}`).join("\n    ") || "    none"}`);
    }
  }

  // ── The summary that is actually comparable ───────────────────────────
  console.log(`\n${"═".repeat(94)}\nSUMMARY — H marks a document about the asker's sector, W one about work he did\n`);
  // Only the questions where EVERY variant exists. The first version of
  // this table averaged `typed` over six questions and `sector` over the
  // four that named a company, which made a smaller mean look like a loss
  // when it was a different set of questions.
  const common = out.filter(r => ORDER.every(n => r.got[n]));
  console.log(`  on the ${common.length} questions where every variant applies ` +
              `(of ${out.length}; the rest named no company)\n`);
  console.log("  variant   this_page owns top1   mean rows   mean H in rows   mean W in rows");
  for (const name of ORDER) {
    const gs = common.map(r => r.got[name]);
    const hs = common.filter(r => health(r.sector));
    const thisPage = gs.filter(g => g.top === "background|this_page").length;
    const meanRows = gs.reduce((a, g) => a + g.rows, 0) / (gs.length || 1);
    const meanH = hs.length
      ? hs.reduce((a, r) => a + r.got[name].ids.filter(id => HEALTH.test(id)).length, 0) / hs.length
      : 0;
    const meanW = gs.reduce((a, g) => a + g.ids.filter(id => WORK.test(id)).length, 0) / (gs.length || 1);
    console.log(`  ${name.padEnd(9)} ${String(thisPage).padStart(2)}/${gs.length}` +
                `${"".padEnd(16)}${meanRows.toFixed(1).padStart(5)}` +
                `${meanH.toFixed(1).padStart(16)}${meanW.toFixed(1).padStart(17)}`);
  }

  // What the generic string adds once the grounded one is there. If
  // `both` retrieves what `field` retrieves, the generic half is spending
  // slots under the cap for nothing.
  const f = common.map(r => r.got.field);
  const b = common.map(r => r.got.both);
  const same = f.filter((g, i) => g.ids.join() === b[i].ids.join()).length;
  const lostToIt = f.reduce((a, g, i) => a + g.ids.filter(id => !b[i].ids.includes(id)).length, 0);
  console.log(`\n  adding the generic string on top of the grounded one:`);
  console.log(`    identical result        ${same}/${f.length}`);
  console.log(`    rows                   ${(f.reduce((a, g) => a + g.rows, 0) / f.length).toFixed(1)} → ` +
              `${(b.reduce((a, g) => a + g.rows, 0) / b.length).toFixed(1)}`);
  console.log(`    sector docs            ${(f.reduce((a, g) => a + g.ids.filter(id => HEALTH.test(id)).length, 0) / f.length).toFixed(1)} → ` +
              `${(b.reduce((a, g) => a + g.ids.filter(id => HEALTH.test(id)).length, 0) / b.length).toFixed(1)}`);
  console.log(`    documents the grounded query had and this one lost: ${lostToIt}`);

  // Did the appended text contribute anything of its own, or is the union
  // just the typed hits? This is what made `sector` look broken.
  console.log("\n  did the appended text add any row the typed query did not have?\n");
  for (const name of ORDER.slice(1)) {
    const gs = common.map(r => ({ v: r.got[name], t: r.got.typed }));
    const added = gs.filter(({ v, t }) => v.ids.some(id => !t.ids.includes(id))).length;
    console.log(`  ${name.padEnd(9)} ${added}/${gs.length}`);
  }
  console.log(`\n  (${spent} web search${spent === 1 ? "" : "es"} this run; sectors cached in baselines/steer-sectors.json)`);
};

main().catch(err => { console.error(err); process.exit(1); });
