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
 */
import fs from "node:fs";
import path from "node:path";

import CONFIG from "../config.js";
import getEngine from "../server/engine.js";
import { PRODUCTION, SERVER_DIR } from "./eval-dataset.js";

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
  for (const [i, b] of before.entries()) {
    const a = after[i];
    console.log(`\n── ${b.truth}  ${b.q.slice(0, 68)}`);
    console.log(`   told the model, before: "${b.corrected.slice(0, 120)}"`);
    console.log(`   told the model, after:  "${a.corrected.slice(0, 120)}"`);
    console.log(`   searched on, after:     "${(a.searchedAs || a.corrected).slice(0, 120)}"`);
    console.log(`\n   BEFORE: ${b.answer.slice(0, 320)}`);
    console.log(`\n   AFTER:  ${a.answer.slice(0, 320)}`);
    console.log(`\n   sources: ${b.sources.join(", ") || "none"}  →  ${a.sources.join(", ") || "none"}`);
  }
};

main().catch(err => { console.error(err); process.exit(1); });
