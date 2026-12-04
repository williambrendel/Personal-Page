/**
 * Build a labelled set of VISITOR-PHRASED questions with known targets.
 *
 *   npm --prefix server run make-paraphrases          build (or top up)
 *   npm --prefix server run make-paraphrases -- --force   rebuild all
 *
 * COSTS MONEY once — one Haiku call per section — then the result is
 * cached in baselines/paraphrases.json and every later measurement is free.
 *
 * ── Why this has to exist ───────────────────────────────────────────────
 *
 * measure-gate.js labels questions using data/follow-ups.questions.json,
 * whose keys are `documentId#question`. Objective, but the questions ARE
 * the corpus's own headings — near-duplicates of the text they index. Of
 * 198, retrieval as typed already places the right document in the top
 * four for 193. A test set the system scores 97% on cannot tell us whether
 * a rewrite pass is worth paying for; it only says the easy case is easy.
 *
 * Real visitors do not type headings. They type "did you ever have to fire
 * anyone", not "Tell me about a time you had to manage a layoff or let
 * someone go." The gap between those two phrasings is the entire problem,
 * and nothing in the repo measures it.
 *
 * So: ask a model to phrase each section's question the way a visitor
 * would, and keep the section's `documentId` as the label. The paraphrase
 * changes the words; the right answer is still the same document.
 *
 * ── Keeping it honest ───────────────────────────────────────────────────
 *
 * The generator is given ONLY the heading, never the section's text. If it
 * saw the answer it would borrow the corpus's vocabulary and the test
 * would flatter retrieval — which is exactly the flaw being fixed.
 *
 * Anaphoric headings are skipped: "Whose fault was it?" is a sub-section
 * read in place, never typed cold, so a paraphrase of it is a question
 * nobody asks. `condense` is the engine's own test for that.
 *
 * A paraphrase that comes back as the heading again, or that drops below a
 * few words, is dropped rather than kept as filler.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import CONFIG from "../config.js";
import runTools from "@williambrendel/llms/src/claude/tools.js";
import { condense } from "@williambrendel/llms/src/pipelines/rag/history.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.dirname(HERE);
const OUT = path.join(SERVER_DIR, "baselines/paraphrases.json");

const force = process.argv.includes("--force");

const PROMPT = (heading) =>
  `A personal website answers questions about one person: William Brendel, an ` +
  `engineering and machine-learning executive. One section of his written corpus is ` +
  `headed with this question:\n\n  ${heading}\n\n` +
  `Write TWO ways a real visitor might ask for that same information, typed into a ` +
  `chat box. Rules:\n` +
  `- Keep the intent identical. Someone reading the section must agree it answers both.\n` +
  `- Use ordinary words, not the heading's words. Do not reuse its distinctive nouns.\n` +
  `- One short and blunt, as if typed quickly, lowercase is fine.\n` +
  `- One longer and more conversational, the way a recruiter or engineer might ask.\n` +
  `- Do not invent facts, names, numbers, employers or dates.\n\n` +
  `Reply with JSON only: {"short":"…","long":"…"}`;

const parse = (text) => {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    const ok = (v) => typeof v === "string" && v.trim().split(/\s+/).length >= 3;
    if (!ok(o.short) || !ok(o.long)) return null;
    return { short: o.short.replace(/\s+/g, " ").trim(), long: o.long.replace(/\s+/g, " ").trim() };
  } catch { return null; }
};

const main = async () => {
  const bank = JSON.parse(
    fs.readFileSync(path.join(SERVER_DIR, "data/follow-ups.questions.json"), "utf8"),
  );
  const dependent = (q) => condense(q, [{ q: "placeholder subject sentence", a: "" }]) !== q;

  const wanted = [];
  for (const key of Object.keys(bank)) {
    if (!key.includes("#")) continue;
    const documentId = key.split("#")[0];
    const heading = key.split("#").slice(1).join("#");
    if (dependent(heading)) continue;
    wanted.push({ documentId, heading });
  }

  const have = !force && fs.existsSync(OUT)
    ? JSON.parse(fs.readFileSync(OUT, "utf8"))
    : { built: null, items: [] };
  const seen = new Set(have.items.map(i => i.heading));
  const todo = wanted.filter(w => !seen.has(w.heading));

  console.log(`${wanted.length} non-anaphoric sections; ${have.items.length} cached; ${todo.length} to build.`);
  if (!todo.length) { console.log("Nothing to do."); return; }

  let built = 0, failed = 0;
  for (const w of todo) {
    let out = null;
    try {
      const r = await runTools(
        // 1500 and not less: this model thinks before it answers, and a
        // tight budget returns stopped:"max_tokens" with truncated JSON,
        // which reads as a refusal. Learnt the hard way, twice.
        { ...CONFIG.HAIKU55, max_tokens: 1500, thinking: undefined, maxRetries: 1 },
        PROMPT(w.heading), { maxSteps: 1 },
      );
      out = parse(r?.output?.text);
    } catch (err) {
      console.log(`  ! ${w.heading.slice(0, 50)} — ${err.message}`);
    }
    if (!out) { failed++; continue; }
    // A "paraphrase" identical to the heading teaches nothing.
    const same = (s) => s.toLowerCase().replace(/\W+/g, " ").trim()
                     === w.heading.toLowerCase().replace(/\W+/g, " ").trim();
    if (same(out.short) && same(out.long)) { failed++; continue; }
    have.items.push({ documentId: w.documentId, heading: w.heading, ...out });
    built++;
    if (built % 20 === 0) process.stdout.write(`  ${built}/${todo.length}\n`);
  }

  have.built = new Date().toISOString();
  fs.writeFileSync(OUT, `${JSON.stringify(have, null, 2)}\n`);
  console.log(`\nbuilt ${built}, failed ${failed}, total ${have.items.length}`);
  console.log(`wrote ${path.relative(SERVER_DIR, OUT)}`);
};

main().catch(err => { console.error(err); process.exit(1); });
