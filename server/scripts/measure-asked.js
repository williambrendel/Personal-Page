/**
 * Does the answer address the message that was sent?
 *
 *   npm --prefix server run measure-asked -- before
 *   npm --prefix server run measure-asked -- after
 *   npm --prefix server run measure-asked              # compare the two
 *
 * Calls the real engine: six questions, one model call each, well under a
 * cent a run. NOT in `npm test`.
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 *
 * Every other measurement in this directory scores RETRIEVAL — did the
 * answering document come back, how high, how many rows survived the floor.
 * All of them said the four production recruiter questions were fine: twelve
 * rows at 0.77-0.80. They answered badly anyway.
 *
 * The reason was not in retrieval. `expansions` appends the question a
 * recruiter MEANS to ask, to steer the search — and that appended text went
 * on to reach the answer prompt as `User query:`, presented as the visitor's
 * own words. So the model was told the recruiter had asked "What should a
 * recruiter know about you? Why are you a fit for a manager role?" and it
 * answered those, which reads as a non-answer to the message actually sent.
 *
 * llms now separates the two (`asked`), and this is the check that the
 * separation does what it is for. It has to look at the ANSWER, because
 * that is the only place the failure was ever visible.
 *
 * ── Why two runs and not one assertion ────────────────────────────────────
 *
 * There is no automatic test for "this answer addresses that message" that
 * is worth trusting. An LLM judge would be another model deciding whether a
 * model answered, and the four cases turn on a distinction — answering the
 * question asked versus a related one — that is exactly where a judge is
 * least reliable.
 *
 * So this reports rather than asserts, and the comparison is between two
 * library states rather than against a fixed expectation. Run it with
 * `before` on the old library, `after` on the new, read both. The machine
 * part is the `asked`/`searchedAs` pair, which is checkable: if `corrected`
 * still carries the appended question, the split is not wired up, and that
 * IS asserted.
 *
 * `searchedAs` appears only when the two strings differ, so its absence on
 * the two NO_HAIKU starters is correct — nothing was appended to those.
 *
 * ── The extracted context ────────────────────────────────────────────────
 *
 * Three different things reach the answer call, and reading one answer you
 * cannot tell which of them it came from. So all three are printed:
 *
 *   extracted   what `detect` pulled out of the words, for free — the
 *               company's name or the host of a URL. A regex; no model.
 *   gathered    what the lookup came back with for that name: one
 *               sentence about the company, from a real web search.
 *   the block   the gathered sentence as the answer prompt actually
 *               receives it — labelled, fenced, attributed to its source.
 *               Built with the engine's own CONTEXT_FIELDS and llms' own
 *               contextBlock, not a reconstruction, because the label is
 *               prompt text and an approximation of it would be showing
 *               something the model never saw.
 *
 * None of that touches retrieval. The block goes to the answer call only,
 * which is the distinction server/server/engine.js exists to keep, and the
 * reason it is worth seeing beside `searchedAs` rather than mixed into it.
 *
 * It is cached separately (`baselines/asked-context.json`) because it does
 * not depend on which library state is installed: the same words extract
 * the same name and the same name buys the same sentence. One web search
 * per distinct company, once, rather than once per run.
 */
import fs from "node:fs";
import path from "node:path";

import CONFIG from "../config.js";
import getEngine, { CONTEXT_FIELDS } from "../server/engine.js";
import { companyLookup, detect, HIRING } from "../server/company-context.js";
import { contextBlock } from "@williambrendel/llms/src/pipelines/context/block.js";
import { PRODUCTION, SERVER_DIR } from "./eval-dataset.js";

const CONTEXT_CACHE = path.join(SERVER_DIR, "baselines/asked-context.json");

/**
 * What the system pulled out of each question, and what it bought with it.
 *
 * Keyed on the lookup's own cache key so two questions naming the same
 * company cost one search, which is what happens live too.
 */
const extractedContext = async () => {
  if (fs.existsSync(CONTEXT_CACHE)) return JSON.parse(fs.readFileSync(CONTEXT_CACHE, "utf8")).rows;

  const seen = new Map();
  const rows = [];
  for (const { q } of PRODUCTION) {
    const found = detect(q);
    let gathered = null;
    if (found) {
      if (!seen.has(found.key)) {
        const raw = await companyLookup.run({ value: found.hint, signal: undefined });
        // Calling `run` directly skips what llms' gated round does to the
        // result, and the block is built from that, not from this. So do
        // the same two things it does: attach the action's provenance —
        // which is the attribution line the model reads, and reads as
        // "undefined" without it — and cap the text at the action's own
        // maxChars. Anything less faithful is a picture of a block the
        // answer call never got.
        const cap = companyLookup.limits.maxChars;
        const text = String(raw?.text ?? "").trim();
        seen.set(found.key, raw && text ? {
          name: companyLookup.name,
          provenance: companyLookup.provenance,
          source: raw.source,
          text: text.length > cap ? `${text.slice(0, cap - 1)}…` : text,
          ...(raw.question ? { question: raw.question } : {}),
        } : null);
      }
      gathered = seen.get(found.key);
    }
    // Exactly what the answer call receives, built the way the engine
    // builds it. `found` is llms' url/name extraction, which this server
    // does not configure, so it is empty here and that is accurate.
    const block = found
      ? contextBlock({
        request: { company: found.hint },
        fields: CONTEXT_FIELDS,
        found: { urls: [], names: {} },
        gathered: gathered ? [gathered] : [],
      })
      : "";
    // Two gates, reported apart. HIRING decides whether a lookup is worth
    // considering AND whether the rewrite is appended; the organisation
    // match decides whether there is anything to look up. Reporting them
    // as one line reads "HIRING did not fire" on a question where it did.
    rows.push({ q, hiring: HIRING.test(q), found, gathered, block });
    process.stdout.write(found ? "+" : ".");
  }
  process.stdout.write("\n");
  fs.writeFileSync(CONTEXT_CACHE, `${JSON.stringify({ built: new Date().toISOString(), rows }, null, 1)}\n`);
  return rows;
};

const file = (label) => path.join(SERVER_DIR, `baselines/asked-${label}.json`);

const flatten = (result) => (result.answer || [])
  .map(c => c.text || "").filter(Boolean)
  .reduce((acc, next) => !acc ? next
    : /\s$/.test(acc) || /^\s/.test(next) ? acc + next : `${acc} ${next}`, "")
  .trim();

const RECRUITER_REWRITE = /What should a recruiter know about you|Why are you a fit/i;

const build = async (label) => {
  const { ask } = await getEngine();
  const rows = [];
  for (const { q, truth } of PRODUCTION) {
    const r = await ask(q, { history: [] });
    rows.push({
      q, truth,
      query:      r.query,
      corrected:  r.corrected,
      searchedAs: r.searchedAs ?? null,
      sources:    [...new Set((r.answer || []).map(c => c?.source?.documentId).filter(Boolean))],
      answer:     flatten(r),
    });
    process.stdout.write(".");
  }
  process.stdout.write("\n");
  fs.writeFileSync(file(label), `${JSON.stringify({ label, built: new Date().toISOString(), floor: CONFIG.RETRIEVAL.floor, rows }, null, 1)}\n`);
  return rows;
};

const show = (rows, label) => {
  console.log(`\n${label.toUpperCase()}\n`);
  let leaked = 0;
  for (const r of rows) {
    const bad = RECRUITER_REWRITE.test(r.corrected);
    if (bad) leaked++;
    console.log(`  ${r.truth}  ${r.q.slice(0, 72)}`);
    console.log(`    told the model: "${r.corrected.slice(0, 110)}${r.corrected.length > 110 ? "…" : ""}"`);
    if (r.searchedAs) console.log(`    searched on:    "${r.searchedAs.slice(0, 110)}${r.searchedAs.length > 110 ? "…" : ""}"`);
    if (bad) console.log("    LEAKED — the appended question is being presented as theirs");
    console.log(`    answer: "${r.answer.slice(0, 200)}${r.answer.length > 200 ? "…" : ""}"`);
    console.log(`    sources: ${r.sources.join(", ") || "none"}`);
    console.log("");
  }
  return leaked;
};

const main = async () => {
  const label = process.argv[2];

  if (label) {
    if (!["before", "after"].includes(label)) {
      console.error('Pass "before" or "after", or nothing to compare them.');
      process.exit(1);
    }
    const leaked = show(await build(label), label);
    console.log(`${leaked}/${PRODUCTION.length} had the appended question presented as the visitor's words.`);
    if (label === "after" && leaked) {
      console.log("\nThe split is not in effect: `corrected` still carries the rewrite.");
      console.log("Check that the engine passes `asked` and that the installed llms has it.");
      process.exit(1);
    }
    return;
  }

  const have = ["before", "after"].filter(l => fs.existsSync(file(l)));
  if (have.length < 2) {
    console.log(`Need both runs. Have: ${have.join(", ") || "neither"}.`);
    console.log("  npm --prefix server run measure-asked -- before   (on the old library)");
    console.log("  npm --prefix server run measure-asked -- after    (on the new one)");
    return;
  }
  const [before, after] = have.map(l => JSON.parse(fs.readFileSync(file(l), "utf8")).rows);
  const ctx = await extractedContext();

  const wrap = (text, pad) => String(text)
    .replace(/\s+/g, " ").trim()
    .replace(/(.{86}\S*)\s/g, `$1\n${pad}`);

  for (const [i, b] of before.entries()) {
    const a = after[i];
    const c = ctx.find(x => x.q === b.q);
    console.log(`\n${"─".repeat(92)}\n${b.truth}`);

    console.log(`\n  THE QUESTION, as typed`);
    console.log(`    ${wrap(b.q, "    ")}`);

    console.log(`\n  EXTRACTED, free, by regex`);
    console.log(`    HIRING:       ${c?.hiring ? "fired — the rewrite gets appended, a lookup is considered" : "did not fire"}`);
    console.log(`    organisation: ${c?.found ? `${c.found.hint}   (cache key "${c.found.key}")` : "none named — nothing to look up"}`);

    console.log(`\n  GATHERED, one web search`);
    if (c?.gathered?.text) {
      console.log(`    ${wrap(c.gathered.text, "    ")}`);
      console.log(`    source: ${c.gathered.source}` +
        (c.gathered.question ? `\n    steer:  ${c.gathered.question}` : "   steer: none (COMPANY_STEER is off)"));
    } else {
      console.log(`    nothing${c?.found ? " — the lookup came back empty" : ""}`);
    }

    console.log(`\n  THE BLOCK the answer call receives (retrieval never sees this)`);
    if (c?.block) {
      for (const line of c.block.trimEnd().split("\n")) console.log(`    | ${line}`);
    } else {
      console.log("    (none)");
    }

    console.log(`\n  THE QUERY RETRIEVAL RAN ON`);
    console.log(`    before: ${wrap(b.searchedAs || b.corrected, "            ")}`);
    console.log(`    after:  ${wrap(a.searchedAs || a.corrected, "            ")}`);
    console.log(`\n  WHAT THE ANSWER CALL WAS TOLD THE QUESTION WAS`);
    console.log(`    before: ${wrap(b.corrected, "            ")}`);
    console.log(`    after:  ${wrap(a.corrected, "            ")}`);

    console.log(`\n  BEFORE  ${wrap(b.answer, "          ")}`);
    console.log(`\n  AFTER   ${wrap(a.answer, "          ")}`);
    console.log(`\n  sources: ${b.sources.join(", ") || "none"}`);
    console.log(`        →  ${a.sources.join(", ") || "none"}`);
  }
};

main().catch(err => { console.error(err); process.exit(1); });
