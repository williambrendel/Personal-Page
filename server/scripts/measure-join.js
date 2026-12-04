/**
 * The join between the person's words and an appended expansion.
 *
 *   npm --prefix server run measure-join
 *
 * Free. Analyzer and retrieval only — no model calls, no network.
 *
 * ── What this measures ─────────────────────────────────────────────────
 *
 * `expansions` (server/server/engine.js) appends question text after the
 * person's own words, and the CONCATENATION is what gets embedded and
 * segmented. llms joined the two with a bare space, so a query that does
 * not end in terminal punctuation fused with the first appended sentence:
 *
 *   "...what should I know about you to move forward with your candidacy
 *    What should a recruiter know about you?"
 *
 * greedySplit is right to leave that alone — nothing marks a boundary
 * there — but the fused segment embeds as neither question. The fix is in
 * the join, not the splitter: terminate the person's words first.
 *
 * Three forms per query, so the fix is attributable:
 *
 *   RAW   no expansion at all — what the person typed.
 *   OLD   joined with a bare space (llms <= 2.11.1).
 *   NEW   person's words terminated, then joined.
 *
 * Both joins are reproduced here rather than swapped into node_modules,
 * so this runs against the published library untouched.
 *
 * ── How to read it ─────────────────────────────────────────────────────
 *
 * `rows` saturates at MAX_OUTPUT_ROWS for every expanded form, so it is
 * NOT the discriminating column — serializeQueryContext hands all of them
 * to the answer prompt either way. The columns that matter are `seg`
 * (did the appended question become its own segment?) and the per-segment
 * detail under it, which is where fusion shows up as a diluted top score.
 */
import fs from "node:fs";

import CONFIG from "../config.js";

// AFTER config, which sets XENOVA_CACHE_DIR.
import { ready as runtimeReady } from "@williambrendel/llms/src/xenova/env.js";
import VectorStore from "@williambrendel/llms/src/VectorStore/index.js";
import SectionResolver from "@williambrendel/llms/src/actions/query/SectionResolver.js";
import buildAnalyze from "@williambrendel/llms/src/xenova/buildAnalyzeQuery/index.js";
import prewarm from "@williambrendel/llms/src/xenova/prewarm.js";
import { retrieve } from "@williambrendel/llms/src/actions/query/index.js";
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

import { HIRING, RECRUITER_REWRITE } from "../server/company-context.js";
import { PRODUCTION } from "./eval-dataset.js";

/** llms <= 2.11.1. */
const joinOld = (q, extra) => `${q} ${extra}`;

/** The fix, mirrored from src/pipelines/answer/engine.js. */
const TERMINATED_RE = /[.!?…]["'”’)\]]*$/;
const terminate = (s) => {
  const t = s.replace(/[\s,;:]+$/, "");
  return !t || TERMINATED_RE.test(t) ? t : `${t}.`;
};
const joinNew = (q, extra) => `${terminate(q.trim())} ${extra}`;

const fires = (q) => (HIRING.lastIndex = 0, HIRING.test(q));

const main = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store, resolver] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  const probe = async (text) => {
    const a = await analyzeQuery(text);
    const { results, perSegmentHits } = await retrieve({
      analysis: a, store, resolver,
      searchOptions: CONFIG.RETRIEVAL, maxOutputRows: MAX_OUTPUT_ROWS,
    });
    const segs = (a.segments ?? []).map((s, i) => {
      const hits = perSegmentHits?.[i] ?? [];
      return {
        text: typeof s === "string" ? s : (s.text ?? ""),
        n: hits.length,
        top: hits.length ? Math.max(...hits.map(h => h.score ?? 0)) : null,
      };
    });
    return { nSeg: segs.length, rows: results.length, segs };
  };

  console.log(`floor ${CONFIG.RETRIEVAL.floor}, cap ${MAX_OUTPUT_ROWS} rows\n`);

  const out = [];
  for (const { q } of PRODUCTION) {
    const hit = fires(q);
    const forms = { RAW: q };
    if (hit) {
      forms.OLD = joinOld(q, RECRUITER_REWRITE);
      forms.NEW = joinNew(q, RECRUITER_REWRITE);
    }

    console.log(`${hit ? "EXPANDS" : "no expansion"}  ${q.slice(0, 92)}`);
    const row = { q, hit, forms: {} };
    for (const [name, text] of Object.entries(forms)) {
      const r = await probe(text);
      row.forms[name] = r;
      console.log(`  ${name.padEnd(4)} seg ${r.nSeg}  rows ${String(r.rows).padStart(2)}`);
      for (const s of r.segs) {
        console.log(`         ${String(s.n).padStart(2)} hits  ` +
          `${s.top === null ? "  —  " : s.top.toFixed(3)}  "${s.text.slice(0, 76)}"`);
      }
    }
    if (hit && forms.NEW === forms.OLD) console.log("  (already terminated — the two joins agree)");
    console.log("");
    out.push(row);
  }

  // ── The summary that decides whether the fix earns its place ──────────
  const changed = out.filter(r => r.hit && r.forms.OLD && r.forms.NEW
    && JSON.stringify(r.forms.OLD.segs) !== JSON.stringify(r.forms.NEW.segs));
  console.log(`expansion fires on ${out.filter(r => r.hit).length}/${out.length} production queries`);
  console.log(`the join changes segmentation on ${changed.length} of them\n`);

  if (changed.length) {
    console.log("  where it changes, the appended question's own segment:");
    console.log("    query                                  OLD hits/top   NEW hits/top");
    for (const r of changed) {
      // The appended question's segment is the one containing its first words.
      const probeFor = (f) => {
        const s = f.segs.find(x => x.text.includes("What should a recruiter know"));
        return s ? `${String(s.n).padStart(2)} / ${s.top === null ? " — " : s.top.toFixed(3)}` : "    fused   ";
      };
      console.log(`    ${r.q.slice(0, 36).padEnd(36)}   ${probeFor(r.forms.OLD)}    ${probeFor(r.forms.NEW)}`);
    }
  }

  fs.writeFileSync("server/baselines/join.json",
    `${JSON.stringify({ built: new Date().toISOString(), floor: CONFIG.RETRIEVAL.floor, rows: out }, null, 1)}\n`);
};

main().catch(err => { console.error(err); process.exit(1); });
