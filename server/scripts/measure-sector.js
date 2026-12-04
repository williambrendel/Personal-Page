/**
 * Can a question phrased at the level of the SECTOR reach the sections that
 * answer it?
 *
 *   npm --prefix server run measure-sector
 *   PROBE_DATASET=/path/to/another/vectorized-dataset npm --prefix server run measure-sector
 *
 * Free. Analyzer and retrieval only — no model calls, no network.
 *
 * ── The defect this measures ───────────────────────────────────────────
 *
 * A recruiter arrives from a job description and types the words that
 * description uses: "mental health care", "digital health", "clinical
 * software". The corpus writes "Heali", "iScribeHealth", "the engine". The
 * two vocabularies never meet, so the query does not retrieve a worse row —
 * it retrieves NOTHING, and the visitor is told nothing is written up.
 *
 * "mental health care" and "healthcare" are 0.06 cosine apart and the floor
 * is 0.68, which is the whole failure: the first returns 0 rows, the second
 * returns a full set.
 *
 * ── Why this script and not a text scan ───────────────────────────────
 *
 * Augmentation generates a question, anchors and variants per fact.
 * `ingest.js` persists only the question text, into
 * `<doc>.questions.json`; anchors and variants are embedded and their text
 * is thrown away (the .bin holds Float32 and nothing else).
 *
 * So grepping the corpus for "mental health" measures one third of the
 * generated vocabulary and silently reports on the rest. A scan over the
 * 1,920 kept questions finds "mental health" 0 times, "clinical" 0 and
 * "regulated" 0 — suggestive, but it cannot see the anchors and variants,
 * which is exactly where the sector rule in the augmentation prompt puts
 * its output.
 *
 * Retrieval can see all of it. A query that returns 0 rows at the floor
 * proves no vector in the corpus — question, anchor, variant, breadcrumb or
 * body — sits within the floor of it. That is the claim worth making, and
 * it is what this file asserts.
 *
 * ── Reading the output ────────────────────────────────────────────────
 *
 * Two shapes are reported separately because they fail differently:
 *
 *   FRAGMENT  "mental health care" — what someone types into a search box.
 *             Reached, if at all, through the generated ANCHORS.
 *   QUESTION  "What have you worked on in mental health care?" — what a
 *             visitor types into a chat box. Reached through the generated
 *             VARIANTS, and the shape that actually matters in production.
 *
 * PROBE_DATASET points the probe at another dataset directory, which is how
 * a before/after is run: copy the dataset, re-ingest into one of them, and
 * compare. Everything else — floor, classifier, analyzer — stays identical,
 * so the only difference is the vectors.
 *
 * ── Measured 2026-12-04, sector rule added to the augmentation prompt,
 *    2 of 61 documents re-ingested (career/iscribehealth, career/heali_ai) ──
 *
 *   rows at floor 0.68                                    before  after
 *   FRAGMENT  "mental health care"                             0      0
 *   FRAGMENT  "digital health"                                 0      0
 *   FRAGMENT  "clinical software"                              2      3
 *   FRAGMENT  "regulated industry experience"                  1      2
 *   FRAGMENT  "patient data"                                   3      4
 *   QUESTION  "…worked on in mental health care?"              2      5
 *   QUESTION  "…worked on in healthcare?"                      6     12
 *
 * Every question-shaped query improved, and the two sections that should
 * answer a healthcare question started doing so: career|heali_ai entered at
 * 0.684 and career|iscribehealth at 0.805. The bare fragments did not move
 * — the anchor half of the rule did not clear the floor — and the new rows
 * sit at 0.680–0.684, barely over it, so a floor change would take them
 * straight back out.
 *
 * Note what the before column says: "…in mental health care?" was 2 rows,
 * not 0. Only the bare fragment is a true zero. The gain is real and it is
 * 2→5, not 0→5.
 */
import CONFIG from "../config.js";

// AFTER config, which sets XENOVA_CACHE_DIR.
import { ready as runtimeReady } from "@williambrendel/llms/src/xenova/env.js";
import VectorStore from "@williambrendel/llms/src/VectorStore/index.js";
import SectionResolver from "@williambrendel/llms/src/actions/query/SectionResolver.js";
import buildAnalyze from "@williambrendel/llms/src/xenova/buildAnalyzeQuery/index.js";
import prewarm from "@williambrendel/llms/src/xenova/prewarm.js";
import { retrieve } from "@williambrendel/llms/src/actions/query/index.js";
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

/**
 * Sector words taken from how the field describes itself, not from how this
 * corpus describes William's part in it — that is the point of the probe.
 */
const PROBES = [
  { shape: "FRAGMENT", q: "mental health care" },
  { shape: "FRAGMENT", q: "digital health" },
  { shape: "FRAGMENT", q: "clinical software" },
  { shape: "FRAGMENT", q: "regulated industry experience" },
  { shape: "FRAGMENT", q: "patient data" },
  { shape: "QUESTION", q: "What have you worked on in mental health care?" },
  { shape: "QUESTION", q: "What have you worked on in healthcare?" },
  { shape: "QUESTION", q: "Have you built anything for clinicians?" },
];

/**
 * The sections a healthcare question should be able to reach. Reported, not
 * asserted: which of them is the single best answer depends on the question,
 * and pinning that here would be a golden-retrieval test, which already
 * exists. What matters is whether ANY of them is reachable at all.
 */
const HEALTH_DOCS = /heali|iscribe|future_of_healthcare_ai/;

const main = async () => {
  const dataset = process.env.PROBE_DATASET || CONFIG.DATASET;

  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store, resolver] = await Promise.all([
    VectorStore.create(dataset),
    SectionResolver.create(CONFIG.MARKDOWNS),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  console.log(`floor ${CONFIG.RETRIEVAL.floor}`);
  console.log(`dataset ${dataset}\n`);

  let zeros = 0;
  for (const { shape, q } of PROBES) {
    const analysis = await analyzeQuery(q);
    const { results } = await retrieve({
      analysis, store, resolver,
      searchOptions: CONFIG.RETRIEVAL, maxOutputRows: MAX_OUTPUT_ROWS,
    });
    const health = results.filter(r => HEALTH_DOCS.test(r.documentId)).length;
    if (!results.length) zeros += 1;

    console.log(`${shape}  ${String(results.length).padStart(2)} rows, ` +
                `${health} from a healthcare section   "${q}"`);
    for (const r of results.slice(0, 3)) {
      console.log(`            ${(r.score ?? 0).toFixed(3)}  ${r.documentId}`);
    }
  }

  console.log(`\n${zeros}/${PROBES.length} probes returned nothing at all.`);
  if (zeros) {
    console.log("A zero is the failure worth fixing: the visitor is told this");
    console.log("is not written up, when it is. Re-ingest with the sector rule");
    console.log("in prompts/augment-section.ppl, then run this again against");
    console.log("the old dataset via PROBE_DATASET to see what moved.");
  }
};

main().catch(err => { console.error(err); process.exit(1); });
