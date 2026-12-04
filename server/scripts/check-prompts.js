/**
 * The prompts' worked examples must not state facts the corpus denies.
 *
 *   npm --prefix server run check-prompts
 *
 * Free. No model calls, no network. Safe for `npm test`.
 *
 * ── Why this exists ────────────────────────────────────────────────────
 *
 * The answer prompt teaches by example: each EXAMPLE block carries a fake
 * Results table with real documentIds, real byte ranges and real section
 * text, then shows the response it should produce. Those examples were
 * copied from the corpus by hand, and nothing kept them in step with it.
 *
 * On 2026-12-04 that cost a wrong fact on the live page. answer.ppl's
 * @greeting-plus-question example held an older copy of
 * background/summary saying "two-time founder", in both the input row and
 * the shown output. The corpus says "three-time founder", and
 * background/book.md even carries a section reconciling the two for
 * anyone who noticed the book's older bio.
 *
 * Four of six tested intro queries answered "I'm an engineering executive
 * and two-time founder" — near-verbatim from the example's output line.
 * The model was not inventing freely; it was copying the only intro it
 * had been shown. That is worse than an invention, because it is stable,
 * confident, and survives a corpus correction untouched.
 *
 * Those queries reached the prompt with an empty Results table, because
 * the classifier had skipped retrieval for them (fixed in llms 2.13.0),
 * so the example was the only material in context. The skip fix removed
 * the main route to it. This closes the source.
 *
 * ── What is checked, and what the first version got wrong ────────────
 *
 * For every example row of the form
 *
 *     - <score>,<documentId>,[<start>,<end>],<sectionText>
 *
 * every SPECIFIC in the example text — a number, a count, a money
 * figure, an "N-time founder" — must appear somewhere in that document
 * as it stands today.
 *
 * The first version of this file asserted something else: that the
 * example text equalled `content.slice(start, end)` exactly. That is the
 * wrong assertion, and it failed all six rows when only one was a real
 * problem. `resolve()` is a plain byte slice, so the test was really
 * asking whether the examples' byte ranges still line up with the
 * corpus — and those ranges are never resolved at runtime. They are
 * literal text inside a prompt, shown to the model to illustrate the
 * output shape. A drifted range teaches nothing false.
 *
 * A drifted FACT does. So the assertion is scoped to specifics and
 * ignores ranges entirely, which also makes it stable against every
 * ordinary corpus edit — a reworded sentence should not fail this.
 * Prose drift is reported below as information, not asserted.
 *
 * This is the same mistake check-offdomain's header records twice: both
 * of its earlier versions tested a proxy for the harm (a citation)
 * instead of the harm (an undisclaimed claim), and both produced false
 * failures. Worth re-reading before tightening anything here.
 *
 * ── The limit of it ───────────────────────────────────────────────────
 *
 * "appears somewhere in the document" is deliberately loose. It catches
 * a specific the corpus has moved past, which is the failure that bit
 * here. It will not catch a specific that is still present but attached
 * to the wrong subject — "raised $4M" moved from one company to another
 * would pass. Tightening that means parsing claims, not strings, and the
 * design for the general version lives in the library's
 * docs/design/grounding.md, where it applies to answers rather than to
 * prompt examples.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import CONFIG from "../config.js";
import SectionResolver from "@williambrendel/llms/src/actions/query/SectionResolver.js";

const PROMPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../prompts");

/**
 * `- 0.652,background|summary,[24,336],I'm an engineering executive…`
 *
 * sectionText runs to end of line and may contain commas, so it is taken
 * as the remainder rather than split on.
 */
const ROW = /^\s*-\s*([0-9.]+),([^,]+),\[(\d+),(\d+)\],(.*)$/;

/** A number, count, money figure, or "N-time" — the things worth getting right. */
const SPECIFIC =
  /\b(?:\$\d[\d,.]*[MBK]?\+?|\d[\d,.]*%?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)-time)\b/gi;

/** The sentence around a token, which is what a fix needs to see. */
const sentenceAround = (document, token) => {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // For "two-time", look for any "<word>-time" so the corpus's own count shows.
  const body = /^(?:one|two|three|four|five|six|seven|eight|nine|ten)-time$/i
    .test(token) ? "[a-z]+-time" : escaped;
  const re = new RegExp(`[^.\\n]*${body}[^.\\n]*\\.`, "i");
  const m = re.exec(document);
  return m ? m[0].trim() : null;
};

const main = async () => {
  const resolver = await SectionResolver.create(CONFIG.MARKDOWNS);

  const files = fs.readdirSync(PROMPTS).filter(f => f.endsWith(".ppl")).sort();
  const failures = [];
  const drift = [];
  let checked = 0;

  for (const file of files) {
    const lines = fs.readFileSync(path.join(PROMPTS, file), "utf8").split("\n");

    for (let i = 0; i < lines.length; i++) {
      const m = ROW.exec(lines[i]);
      if (!m) continue;
      const documentId = m[2].trim();
      const range = [Number(m[3]), Number(m[4])];
      const exampleText = m[5];
      const where = `${file}:${i + 1}`;
      checked++;

      // getPath is the supported accessor; read the file through it
      // rather than reaching into the resolver's internal map.
      const docPath = resolver.getPath(documentId);
      const document = docPath ? fs.readFileSync(docPath, "utf8") : null;

      if (document === null) {
        failures.push({
          where, documentId, stale: [],
          why: "the corpus has no document with that documentId",
          example: exampleText, document: null,
        });
        continue;
      }

      const inExample = [...new Set(exampleText.match(SPECIFIC) || [])];
      const stale = inExample.filter(
        tok => !document.toLowerCase().includes(tok.toLowerCase()));

      if (stale.length) {
        failures.push({
          where, documentId, stale,
          why: `states ${stale.length === 1 ? "a specific" : "specifics"} the document does not contain`,
          example: exampleText, document,
        });
        continue;
      }

      const slice = resolver.resolve(documentId, range);
      if (slice === null || slice.trim() !== exampleText.trim()) {
        drift.push({ where, documentId, range });
      }
    }
  }

  console.log(`prompt examples: ${checked} retrieval rows across ${files.length} prompt file(s)\n`);

  for (const f of failures) {
    console.log(`  FAIL  ${f.where}  ${f.documentId}`);
    console.log(`        ${f.why}: ${f.stale.join(", ") || "-"}`);
    console.log(`        example: "${f.example.slice(0, 104)}${f.example.length > 104 ? "…" : ""}"`);
    if (f.document) {
      for (const tok of f.stale) {
        const sentence = sentenceAround(f.document, tok);
        if (sentence) {
          console.log(`        corpus:  "${sentence.slice(0, 104)}${sentence.length > 104 ? "…" : ""}"`);
        }
      }
    }
    console.log("");
  }

  if (drift.length) {
    console.log(`prose drift — ${drift.length} example(s) no longer quote their section`);
    console.log("verbatim. Not asserted: the facts check out, and the ranges are");
    console.log("illustrative text the runtime never resolves.\n");
    for (const d of drift) console.log(`  ${d.where}  ${d.documentId} [${d.range.join(",")}]`);
    console.log("");
  }

  if (failures.length) {
    console.log(`${failures.length} example row(s) state a fact the corpus contradicts.`);
    console.log("Update the prompt example to today's wording. A stale example is");
    console.log("not inert: when retrieval returns nothing the model has only the");
    console.log("example to copy, and it copies it.");
    process.exit(1);
  }
  console.log(`prompt examples: OK — ${checked} rows, no contradicted specifics.`);
};

main().catch(err => { console.error(err); process.exit(1); });
