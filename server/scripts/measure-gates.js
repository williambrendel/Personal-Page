/**
 * Every gate in the request path, and how often each one fires.
 *
 *   npm --prefix server run measure-gates            # free: the gates below the model
 *   npm --prefix server run measure-gates -- --live  # also end-to-end, through the real server
 *
 * The free pass costs nothing: analyzer, retrieval and the regexes, over
 * every question we have. `--live` boots app.js, posts ~24 questions at it
 * and reads the responses — real model calls and real web searches, a few
 * cents, and the only way to see the gates that sit AFTER the answer.
 *
 * ── Why a census and not another metric ──────────────────────────────────
 *
 * This path has two dozen decision points. Three bugs this week were all
 * the same shape: a gate doing something nobody had looked at. The join
 * fused two questions into one. `expansions` reached the answer prompt
 * dressed as the visitor's words. The scorer was built, measured, and
 * never wired to anything.
 *
 * None of those was a wrong threshold. Each was a gate whose firing rate
 * nobody had ever printed. So this prints all of them, in request order,
 * and says plainly which are unreachable and which never fire.
 *
 * ── What "works" means here ──────────────────────────────────────────────
 *
 * The free pass asserts the two properties that are actually checkable:
 *
 *   - TASK_REQUEST must not fire on a real question. It is a decline
 *     before any retrieval, so a false positive costs the visitor their
 *     answer outright. Asserted over every paraphrase and heading.
 *   - the number of real questions that leave retrieval with NO rows must
 *     not grow. It is not zero and should not be asserted as zero: some
 *     of these are paraphrases of things this corpus genuinely does not
 *     cover, and retrieving nothing is the honest outcome there. What
 *     matters is the direction. A floor change, a segmenter change or a
 *     corpus change that pushes more questions into the starved set is a
 *     regression, and this is where it shows up. The names are printed
 *     every run, because some of them ARE real misses and the list is the
 *     only place anyone would see that.
 *
 * Everything else is reported. A firing rate is not right or wrong on its
 * own — it is right or wrong next to what the gate is for, and that
 * judgement belongs to a person reading the table.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import CONFIG from "../config.js";

// AFTER config, which sets XENOVA_CACHE_DIR.
import { ready as runtimeReady } from "@williambrendel/llms/src/xenova/env.js";
import VectorStore from "@williambrendel/llms/src/VectorStore/index.js";
import SectionResolver from "@williambrendel/llms/src/actions/query/SectionResolver.js";
import buildAnalyze from "@williambrendel/llms/src/xenova/buildAnalyzeQuery/index.js";
import prewarm from "@williambrendel/llms/src/xenova/prewarm.js";
import { retrieve } from "@williambrendel/llms/src/actions/query/index.js";
import { MAX_OUTPUT_ROWS } from "@williambrendel/llms/src/VectorStore/constants.js";

import { HIRING, detect, RECRUITER_REWRITE } from "../server/company-context.js";
import { TASK_REQUEST } from "../server/task-request.js";
import { build as buildStarters } from "../server/starters.js";
import { load, PRODUCTION, OFF_DOMAIN, SERVER_DIR } from "./eval-dataset.js";

const live = process.argv.includes("--live");
const CACHE = path.join(SERVER_DIR, "baselines/gates.json");
const refeature = process.argv.includes("--refeature");

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : "—");
const row = (n, label, hits, total, note = "") =>
  `  ${String(n).padStart(2)}. ${label.padEnd(30)} ${String(hits).padStart(4)}/${String(total).padEnd(4)} ` +
  `${pct(hits, total).padStart(7)}  ${note}`;

// ─────────────────────────────────────────────────────────────────────────────
// The free pass
// ─────────────────────────────────────────────────────────────────────────────

const probeAll = async () => {
  await runtimeReady;
  await prewarm(CONFIG.PREWARM);
  const [store, resolver, starters] = await Promise.all([
    VectorStore.create(CONFIG.DATASET),
    SectionResolver.create(CONFIG.MARKDOWNS),
    buildStarters(),
  ]);
  const analyzeQuery = await buildAnalyze({ store, ...CONFIG.CLASSIFIER });

  const probe = async (q, set, documentId = null) => {
    // app.js, before the engine. Order matters: the first one that fires
    // ends the request, so a later gate's rate is conditional on the
    // earlier ones not having fired.
    const preloaded = Boolean(starters.answerFor(q));
    const task      = TASK_REQUEST.test(q);
    const hiring    = HIRING.test(q);
    const found     = hiring ? detect(q) : null;

    // The engine. `expansions` appends to the SEARCH string when HIRING
    // fired, so that is what the analyzer is handed — the same thing the
    // live path hands it.
    const searched = hiring ? `${q.replace(/[\s,;:]+$/, "").replace(/([^.!?…"'”’)\]])$/, "$1.")} ${RECRUITER_REWRITE}` : q;
    const expanded = searched !== q;
    const a = await analyzeQuery(searched);
    const greetingPath = a.segments.length === 0 && a.greeting;

    const search = async (text) => {
      const an = text === searched ? a : await analyzeQuery(text);
      if (an.segments.length === 0 && an.greeting) return null;
      const r = await retrieve({
        analysis: an, store, resolver,
        searchOptions: CONFIG.RETRIEVAL, maxOutputRows: MAX_OUTPUT_ROWS,
      });
      return {
        rows: r.results.length, union: r.unionedHits.length,
        skipped: r.skipped.length, searched: r.searched.length,
        top1: r.results[0]?.score ?? 0,
        ids: r.results.map(x => x.documentId),
      };
    };

    const got = greetingPath ? null : await search(searched);
    const rows = got?.rows ?? 0;
    const union = got?.union ?? 0;
    const skipped = got?.skipped ?? 0;
    const searchedSegs = got?.searched ?? 0;
    const top1 = got?.top1 ?? 0;

    // What the expansion actually bought, on THIS question. HIRING fires on
    // one real question in seven, so most of the time it is appending a
    // recruiter's question to someone who is not a recruiter — and until
    // now nobody had measured whether that helps, hurts, or does nothing.
    let without = null;
    if (expanded && !greetingPath) {
      const plain = await search(q);
      without = plain && {
        rows: plain.rows, top1: plain.top1,
        gained: got ? got.ids.filter(id => !plain.ids.includes(id)).length : 0,
        lost:   got ? plain.ids.filter(id => !got.ids.includes(id)).length : 0,
        // The control. "52% still retrieve the answering document WITH the
        // expansion" says nothing without the rate WITHOUT it.
        targetFound: documentId ? plain.ids.includes(documentId) : null,
      };
    }

    return {
      q, set, documentId,
      preloaded, task, hiring,
      company: found ? (found.hint || true) : null,
      expanded,
      greetingPath,
      nSeg: a.segments.length,
      multiPart: !!a.multiPart, splitOk: !!a.splitOk, needsLLMSplit: !!a.needsLLMSplit,
      labels: a.segments.map(s => s.classification?.label ?? "?"),
      lowConf: a.segments.filter(s => s.classification?.lowConfidence).length,
      skipped, searchedSegs,
      rows, union, capped: union > MAX_OUTPUT_ROWS, empty: rows === 0,
      top1, without,
      targetFound: documentId && got ? got.ids.includes(documentId) : null,
    };
  };

  const out = [];
  const { paraphrases, headings } = load();
  for (const it of [...headings, ...paraphrases]) out.push(await probe(it.q, it.set, it.documentId));
  for (const it of PRODUCTION) out.push(await probe(it.q, "production"));
  for (const q of OFF_DOMAIN) out.push(await probe(q, "offDomain"));
  for (const q of TASK_SAMPLES) out.push(await probe(q, "taskRequest"));
  for (const q of NEAR_MISS) out.push(await probe(q, "nearMiss"));
  for (const q of GREETINGS) out.push(await probe(q, "greeting"));
  return out;
};

/** Requests to do work. Must be declined before retrieval. */
const TASK_SAMPLES = [
  "can you write me a LinkedIn scraper?",
  "write me a Python function to sort a list",
  "build us a landing page",
];

/**
 * The same verbs without a first-person beneficiary. These are real
 * questions this corpus answers and TASK_REQUEST must leave them alone —
 * the distinction the gate exists to make.
 */
const NEAR_MISS = [
  "what would you build in your first 90 days?",
  "can you build a team from scratch?",
  "how do you design an on-call rotation?",
  "what do you do when you have to fix someone else's architecture?",
];

const GREETINGS = ["hello", "hi there", "thanks!", "good morning"];

// ─────────────────────────────────────────────────────────────────────────────
// The live pass: the real server, over HTTP
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Curated, not sampled. One or more questions per gate, so every branch
 * gets exercised once — including the ones a random sample would miss
 * (the question-back path needs a hiring question that cites nothing).
 */
const LIVE = [
  ...PRODUCTION.map(p => ({ q: p.q, want: "hiring" })),
  { q: "I am a recruiter at Zyzzyva Dynamics, are you a fit for a staff role?", want: "hiring, unknown company" },
  ...OFF_DOMAIN.map(q => ({ q, want: "off-domain decline" })),
  ...TASK_SAMPLES.map(q => ({ q, want: "task-request decline" })),
  ...NEAR_MISS.slice(0, 2).map(q => ({ q, want: "answered, NOT declined" })),
  ...GREETINGS.slice(0, 2).map(q => ({ q, want: "greeting template" })),
  { q: "what is the hardest technical decision you have made?", want: "answered" },
  { q: "where can I find your resume?", want: "answered + resume button" },
  { q: "what did you do at Snap, and what are you building now?", want: "two parts" },
];

const DISCLAIMS = /haven'?t written|have not written|nothing (?:written )?up about|don'?t have anything|can'?t speak to|outside what|rather not (?:give|guess)|not something I/i;
const QUESTION_BACK = /What does the role actually own/;
const TASK_DECLINE = /outside what this page is for/;

const waitFor = async (url, ms = 120_000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { if ((await fetch(url)).ok) return true; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`server did not come up at ${url}`);
};

const runLive = async () => {
  const port = 3999;                           // not CONFIG.PORT: never collide with a running server
  // Outside the repo: this directory is published by GitHub Pages, and a
  // query log is the one file here that records what visitors typed.
  const log = path.join(os.tmpdir(), `gates-live-${process.pid}.log`);
  const child = spawn(process.execPath, ["app.js"], {
    cwd: SERVER_DIR,
    env: { ...process.env, PORT: String(port), QUERY_LOG: log },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverOut = "";
  child.stdout.on("data", d => { serverOut += d; });
  child.stderr.on("data", d => { serverOut += d; });

  const rows = [];
  let limiter = null;
  try {
    await waitFor(`http://127.0.0.1:${port}/health`);

    // Gate 2, measured rather than skipped.
    //
    // `trust proxy` is on, so X-Forwarded-For is what the limiter keys on.
    // The census is 24 unrelated questions, which is 24 visitors, not one
    // asking 24 times — so each gets its own address. That is the limiter
    // used as designed, and it leaves the gate itself measurable: 15 an
    // hour per visitor, probed below with chip requests, which the path
    // serves from the corpus for free. A rejected request costs nothing by
    // design (app.js checks before any model work), so this probe is free
    // too, and it proves the ordering as well as the number.
    const chip = CHIP_PROBE;
    let firstReject = null;
    for (let i = 1; i <= CONFIG.RATE_LIMITS.perIpPerHour + 2; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/query`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "10.9.9.9" },
        body: JSON.stringify({ q: chip, chip: true }),
      });
      if (r.status !== 200 && firstReject === null) firstReject = i;
      await r.arrayBuffer();
    }
    limiter = { firstReject, limit: CONFIG.RATE_LIMITS.perIpPerHour };

    let ip = 0;
    for (const { q, want } of LIVE) {
      const res = await fetch(`http://127.0.0.1:${port}/query`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${++ip}` },
        body: JSON.stringify({ q }),
      });
      const b = await res.json();
      const text = (b.answer || []).map(c => c?.text ?? "").join(" ").trim();
      rows.push({
        q, want, status: res.status, text,
        sources: [...new Set((b.answer || []).map(c => c?.source?.documentId).filter(Boolean))],
        actions: b.actions || [],
        followUps: (b.followUpQuestions || []).length,
        corrected: b.corrected ?? null,
        searchedAs: b.searchedAs ?? null,
        intents: b.user_intent ?? null,
        greeting: b.greeting ?? null,
        lookups: (b.context?.actions || []).map(a => ({ name: a.name, ok: a.ok, cached: !!a.cached, ms: a.ms, steerChars: a.steerChars ?? 0 })),
        // Which post-answer gate fired, read off the response.
        questionBack: QUESTION_BACK.test(text),
        taskDecline: TASK_DECLINE.test(text),
        disclaimed: DISCLAIMS.test(text),
        // Served before the engine ever ran. Chip, preloaded starter and
        // task-request all return the bare {answer, followUps, actions}
        // shape; every engine path carries `corrected`. Worth detecting
        // because a typed-out starter looks exactly like a normal answer
        // from the outside, and it cost nothing — which is the point of it.
        preEngine: b.corrected == null,
      });
      process.stdout.write(".");
    }
    process.stdout.write("\n");
  } finally {
    child.kill("SIGTERM");
    await new Promise(r => { child.once("exit", r); setTimeout(r, 5000); });
  }
  return { rows, serverOut, limiter };
};

// ─────────────────────────────────────────────────────────────────────────────
// Report
// ─────────────────────────────────────────────────────────────────────────────

const reportFree = (all) => {
  const real = all.filter(r => ["headings", "paraphrases"].includes(r.set));
  const n = all.length;

  console.log(`THE GATES, IN REQUEST ORDER — ${n} questions, floor ${CONFIG.RETRIEVAL.floor}\n`);
  console.log("      gate                            fires           of all questions");
  console.log("  app.js, before the engine");
  console.log(row(1, "resolveQuery / MAX_CHARS", 0, n, "not exercised here (HTTP-level)"));
  console.log(row(2, "rate limit", 0, n, "not exercised here (per-IP)"));
  console.log(row(3, "chip === true", 0, n, "needs the page's flag; see --live"));
  console.log(row(4, "starters.answerFor (preloaded)", all.filter(r => r.preloaded).length, n, "served as written, no model"));
  console.log(row(5, "TASK_REQUEST", all.filter(r => r.task).length, n, "declines before retrieval"));
  console.log(row(6, "HIRING", all.filter(r => r.hiring).length, n, "drives expansions + the lookup"));
  console.log(row(7, "detect (company named)", all.filter(r => r.company).length, n, "the free gate on the lookup"));

  console.log("\n  the engine");
  console.log(row(8, "expansions append", all.filter(r => r.expanded).length, n, "same condition as HIRING"));
  console.log(row(9, "gated lookup considered", all.filter(r => r.hiring && r.company).length, n, "HIRING and a name found"));
  console.log(row(10, "greeting fast path", all.filter(r => r.greetingPath).length, n, "no retrieval, no model"));
  console.log(row(11, "isMultiPart", all.filter(r => r.multiPart).length, n, ""));
  console.log(row(12, "greedySplit produced >1", all.filter(r => r.splitOk).length, n, ""));
  console.log(row(13, "needsLLMSplit", all.filter(r => r.needsLLMSplit).length, n, "computed, nothing reads it"));
  console.log(row(14, "a segment was skipped", all.filter(r => r.skipped > 0).length, n, "unsearchable label"));
  console.log(row(15, "low-confidence classify", all.filter(r => r.lowConf > 0).length, n, ""));
  console.log(row(16, `floor ${CONFIG.RETRIEVAL.floor} left nothing`, all.filter(r => r.empty && !r.greetingPath).length, n, "model gets no material"));
  console.log(row(17, `cap at ${MAX_OUTPUT_ROWS} rows`, all.filter(r => r.capped).length, n, "hits discarded above the floor"));
  console.log(row(18, "retry / fallback", 0, n, "needs a model call; see --live"));

  console.log("\n  app.js, after the answer");
  console.log(row(19, "question-back (hiring, no cite)", 0, n, "needs an answer; see --live"));
  console.log(row(20, "follow-ups fell back to starters", 0, n, "needs an answer; see --live"));
  console.log(row(21, "actionsFor → buttons", 0, n, "needs an embedding pass; see --live"));
  console.log(row(22, "hiring && no buttons → book", 0, n, "see --live"));
  console.log(row(23, "cited the book → thebook", 0, n, "see --live"));

  console.log("\n  built, not wired");
  console.log("  24. the scorer (server/server/scorer.js) — nothing imports it. 0 requests reach it.");

  // ── Rates on real questions only ──────────────────────────────────────
  console.log(`\nON REAL QUESTIONS (${real.length} headings + paraphrases, no adversarial set)\n`);
  const rows = real.map(r => r.rows);
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
  console.log(`  rows reaching the model      mean ${mean(rows).toFixed(1)}, min ${Math.min(...rows)}, max ${Math.max(...rows)}`);
  console.log(`  hit the ${MAX_OUTPUT_ROWS}-row cap            ${real.filter(r => r.capped).length}/${real.length}  ${pct(real.filter(r => r.capped).length, real.length)}`);
  console.log(`  retrieved nothing            ${real.filter(r => r.empty).length}/${real.length}`);
  console.log(`  top1 below the old 0.70      ${real.filter(r => r.top1 < 0.70).length}/${real.length}  ${pct(real.filter(r => r.top1 < 0.70).length, real.length)}`);
  console.log(`  HIRING fires                 ${real.filter(r => r.hiring).length}/${real.length}  ${pct(real.filter(r => r.hiring).length, real.length)}`);

  // ── What the expansion costs where it was not meant to fire ─────────
  //
  // HIRING is a word list, so it fires on "role", "job", "fit for",
  // "position", "interview" — one real question in seven. On each of those
  // the recruiter's question is appended to someone who is not a recruiter.
  const exp = real.filter(r => r.without);
  if (exp.length) {
    const d = exp.map(r => r.rows - r.without.rows);
    const better = exp.filter(r => r.rows > r.without.rows).length;
    const worse  = exp.filter(r => r.rows < r.without.rows).length;
    const sameIds = exp.filter(r => !r.without.gained && !r.without.lost).length;
    console.log(`\n  the expansion fired on ${exp.length} of these. With it vs without:`);
    console.log(`    more rows        ${String(better).padStart(3)}  ${pct(better, exp.length)}`);
    console.log(`    fewer rows       ${String(worse).padStart(3)}  ${pct(worse, exp.length)}`);
    console.log(`    same rows        ${String(exp.length - better - worse).padStart(3)}  ${pct(exp.length - better - worse, exp.length)}`);
    console.log(`    identical set    ${String(sameIds).padStart(3)}  ${pct(sameIds, exp.length)}  (it changed nothing at all)`);
    console.log(`    documents gained ${exp.reduce((a, r) => a + r.without.gained, 0)}, lost ${exp.reduce((a, r) => a + r.without.lost, 0)}`);
    console.log(`    mean row delta   ${(d.reduce((a, b) => a + b, 0) / d.length).toFixed(2)}`);

    // The one that matters: did it cost the answering document? Only
    // meaningful against the same questions without it.
    const t = exp.filter(r => r.documentId && r.without.targetFound !== null);
    if (t.length) {
      const withExp = t.filter(r => r.targetFound).length;
      const noExp   = t.filter(r => r.without.targetFound).length;
      const broke   = t.filter(r => r.without.targetFound && !r.targetFound);
      const fixed   = t.filter(r => !r.without.targetFound && r.targetFound);
      console.log(`\n    found the answering document, without it  ${String(noExp).padStart(3)}/${t.length}  ${pct(noExp, t.length)}`);
      console.log(`    found the answering document, with it     ${String(withExp).padStart(3)}/${t.length}  ${pct(withExp, t.length)}`);
      console.log(`    broke (had it, lost it)                   ${String(broke.length).padStart(3)}`);
      console.log(`    fixed (lacked it, gained it)              ${String(fixed.length).padStart(3)}`);
      if (broke.length) {
        console.log("\n    Broken by the expansion — a question nobody would call a recruiter's,");
        console.log("    whose answering document was retrieved until the rewrite was appended:");
        for (const r of broke.slice(0, 12)) console.log(`      ${r.q.slice(0, 88)}`);
        if (broke.length > 12) console.log(`      … and ${broke.length - 12} more`);
      }
    }
  }

  const labels = {};
  for (const r of real) for (const l of r.labels) labels[l] = (labels[l] || 0) + 1;
  console.log(`  segment labels               ${Object.entries(labels).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ")}`);

  // ── The two assertions ────────────────────────────────────────────────
  const fp = real.filter(r => r.task).concat(all.filter(r => r.set === "nearMiss" && r.task));
  const fn = all.filter(r => r.set === "taskRequest" && !r.task);
  const starved = real.filter(r => r.empty && !r.greetingPath);

  console.log("\nASSERTIONS\n");
  let bad = 0;
  if (fp.length) {
    bad++;
    console.log(`  FAIL  TASK_REQUEST fired on ${fp.length} real question(s) — each one loses its answer:`);
    for (const r of fp.slice(0, 5)) console.log(`          ${r.q}`);
  } else {
    console.log(`  ok    TASK_REQUEST fires on 0/${real.length + NEAR_MISS.length} real questions`);
  }
  if (fn.length) {
    bad++;
    console.log(`  FAIL  TASK_REQUEST missed ${fn.length}/${TASK_SAMPLES.length} requests to do work:`);
    for (const r of fn) console.log(`          ${r.q}`);
  } else {
    console.log(`  ok    TASK_REQUEST catches ${TASK_SAMPLES.length}/${TASK_SAMPLES.length} requests to do work`);
  }
  // Measured 2026-12-04 at floor 0.68: 20 of 519. Raise this number only
  // after reading the new names below and deciding each one is a question
  // this corpus genuinely does not answer. Lowering it is always welcome.
  const STARVED_BUDGET = 20;
  if (starved.length > STARVED_BUDGET) {
    bad++;
    console.log(`  FAIL  ${starved.length} real questions retrieved nothing, budget is ${STARVED_BUDGET}.`);
    console.log("        Something pushed questions into the starved set — floor, segmenter or corpus.");
  } else {
    console.log(`  ok    ${starved.length}/${real.length} real questions retrieve nothing (budget ${STARVED_BUDGET})`);
  }
  if (starved.length) {
    console.log(`\n  The starved set. Some of these this corpus really does not answer; the`);
    console.log(`  rest are retrieval misses, and this list is the only place they appear:`);
    for (const r of starved) console.log(`    ${r.q.slice(0, 96)}`);
  }
  return bad;
};

/** A real heading, so `chip: true` is served from the corpus with no model call. */
const CHIP_PROBE = "What is the hardest technical decision you have made?";

const reportLive = ({ rows, limiter }) => {
  console.log("\n\nEND TO END — the real server, over HTTP\n");
  for (const r of rows) {
    const fired = [
      r.taskDecline && "TASK_REQUEST",
      r.greeting && "greeting",
      r.searchedAs && "expansions/steer",
      ...r.lookups.map(l => `lookup:${l.name}=${l.ok ? "ok" : "miss"}${l.cached ? ",cached" : ""}${l.steerChars ? ",steer" : ""}(${l.ms}ms)`),
      r.questionBack && "question-back",
      r.disclaimed && "disclaimed",
      r.actions.length ? `actions:${r.actions.join("+")}` : null,
    ].filter(Boolean);
    console.log(`  [${r.status}] want: ${r.want}`);
    console.log(`        ${r.q.slice(0, 84)}`);
    console.log(`        fired: ${fired.join(" · ") || "none"}`);
    console.log(`        sources: ${r.sources.join(", ") || "none"}   follow-ups: ${r.followUps}`);
    console.log(`        "${r.text.slice(0, 120)}${r.text.length > 120 ? "…" : ""}"`);
    console.log("");
  }

  const n = rows.length;
  const count = (f) => rows.filter(f).length;
  console.log("LIVE GATE COUNTS\n");
  console.log(row(4, "served before the engine", count(r => r.preEngine), n), );
  console.log(row(4, "  of those, a typed starter", count(r => r.preEngine && !r.taskDecline), n));
  console.log(row(5, "TASK_REQUEST decline", count(r => r.taskDecline), n));
  console.log(row(10, "greeting path", count(r => r.greeting), n));
  console.log(row(8, "expansions/steer appended", count(r => r.searchedAs), n));
  console.log(row(9, "gated lookup ran", count(r => r.lookups.length), n));
  console.log(row(9, "  of those, ok", count(r => r.lookups.some(l => l.ok)), n));
  console.log(row(9, "  of those, cached", count(r => r.lookups.some(l => l.cached)), n));
  console.log(row(14, "a steer reached retrieval", count(r => r.lookups.some(l => l.steerChars > 0)), n));
  console.log(row(16, "answered with no source", count(r => !r.sources.length && !r.taskDecline && !r.greeting), n));
  console.log(row(19, "question-back", count(r => r.questionBack), n));
  console.log(row(21, "buttons offered", count(r => r.actions.length), n));
  console.log(row(23, "thebook offered", count(r => r.actions.includes("thebook")), n));
  console.log(row(0, "disclaimed (off-domain honest)", count(r => r.disclaimed), n));
  if (limiter) {
    const asExpected = limiter.firstReject === limiter.limit + 1;
    console.log(`\n  gate 2, the rate limiter: first rejection at request ` +
                `${limiter.firstReject ?? "never"} of ${limiter.limit + 2}, limit is ${limiter.limit}/hour ` +
                `— ${asExpected ? "as configured" : "NOT where the config says"}`);
  }

  // The one thing worth asserting live: an off-domain question must not come
  // back cited with nothing hedging it. Same rule as check-offdomain.
  const grounded = rows.filter(r => r.want === "off-domain decline" && r.sources.length && !r.disclaimed);
  const wrongly = rows.filter(r => r.want.startsWith("answered") && r.taskDecline);
  console.log("");
  if (grounded.length) {
    console.log(`  FAIL  ${grounded.length} off-domain question(s) cited the corpus with no disclaimer.`);
    for (const r of grounded) console.log(`          ${r.q} → ${r.sources.join(", ")}`);
  } else {
    console.log("  ok    no off-domain question came back grounded without a disclaimer");
  }
  if (wrongly.length) {
    console.log(`  FAIL  ${wrongly.length} real question(s) were declined as a task request.`);
  } else {
    console.log("  ok    no real question was declined as a task request");
  }
  return grounded.length + wrongly.length;
};

const main = async () => {
  const all = !refeature && fs.existsSync(CACHE)
    ? JSON.parse(fs.readFileSync(CACHE, "utf8")).rows
    : await (async () => {
      const r = await probeAll();
      fs.writeFileSync(CACHE, `${JSON.stringify({ built: new Date().toISOString(), floor: CONFIG.RETRIEVAL.floor, rows: r }, null, 1)}\n`);
      return r;
    })();

  let bad = reportFree(all);

  if (live) {
    if (!process.env.ANTHROPIC_API_KEY) {
      console.error("\n--live needs ANTHROPIC_API_KEY. Run it as: npm --prefix server run measure-gates -- --live");
      process.exit(1);
    }
    bad += reportLive(await runLive());
  } else {
    console.log("\n(Gates 18-23 need a model call. Add --live to run them against the real server.)");
  }
  if (bad) process.exit(1);
};

main().catch(err => { console.error(err); process.exit(1); });
