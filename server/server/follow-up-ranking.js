/**
 * Which of the questions this corpus can answer to offer next.
 *
 * ── What is already there, and what it does ───────────────────────────
 *
 * `ingest.js` keeps the question of every generated augmentation row —
 * 1,920 of them across 487 sections — and starters.js makes them the
 * follow-up pool. That choice is the valuable half and it is not mine: a
 * question belonging to a section retrieval just ranked is, by
 * construction, one this corpus answers, so offering it cannot promise
 * something that is not written up. A freely generated follow-up has no
 * such guarantee.
 *
 * What the library then does with that pool is the part this file changes.
 * `followUps()` in llms takes, per cited document in citation-count order,
 * the FIRST persisted question of the next uncited section in DOCUMENT
 * order. Both orders are arbitrary with respect to the visitor: the first
 * question of a section is first because the augmentation model emitted it
 * first, and the next section is next because of where it sits in the file.
 * Nothing scores a candidate against why this person is here.
 *
 * ── The objective ─────────────────────────────────────────────────────
 *
 * A follow-up is not "the most relevant question". The most relevant
 * question to "what did you do at Heali?" is another question about Heali,
 * and it was probably just answered. What is wanted is a step AHEAD: still
 * about why the visitor came, but opening something the answer did not
 * cover. So three terms, and the second is the one that makes it a
 * follow-up rather than a search result:
 *
 *   score(c) =        cos(c, steer)        relevant to why they are here
 *             - LAMBDA_ASKED  * cos(c, asked)     not what was just answered
 *             - LAMBDA_SPREAD * max cos(c, taken) not each other
 *
 * Greedy, because the third term only makes sense against what has already
 * been taken. This is maximal marginal relevance with the redundancy term
 * split in two: one against the question, one against the set.
 *
 * ── What `steer` is, and why not simply the query ─────────────────────
 *
 * If `steer` were the visitor's question, the first and second terms would
 * be the same vector with opposite signs and the ranking would be noise. It
 * has to be something the question is not:
 *
 *   With extracted context — a recruiter who named their company, so the
 *   gate found a sector — `steer` is that context, blended with the cited
 *   material rather than used raw. Grounding expansion in the retrieved
 *   corpus instead of in the model's own knowledge is CSQE's result and
 *   this repo's: `measure-steer` found the ungrounded recruiter rewrite
 *   retrieving `background|this_page` top on 4 of 4 production queries.
 *
 *   Without it, `steer` is the centroid of the cited rows alone: the
 *   subject area the answer came from, which is not the sentence that was
 *   typed. "What did you do at Heali?" and the Heali material are different
 *   vectors, and the gap between them is the room a follow-up lives in.
 *
 * ── What this deliberately does not do ────────────────────────────────
 *
 * It does not add candidates. The pool is exactly the pool the library
 * would draw from — persisted questions of uncited sections of cited
 * documents — so a ranking change cannot introduce a question the corpus
 * cannot answer. Every suppression the library applies is applied here, and
 * `isProtected` on top of `NEVER_SUGGEST`, which the server does not pass
 * today. That makes the A/B slightly unfair in the ranker's favour on
 * safety, and it is the right way round to be unfair.
 *
 * It also does not call a model. Everything here is cosine over vectors
 * that either exist already or are embedded once and cached.
 *
 * ── Cost ──────────────────────────────────────────────────────────────
 *
 * Candidate questions are embedded lazily and memoised for the process, so
 * the first request touching a document pays for its questions and every
 * later one pays nothing. MAX_CANDIDATES caps the per-request worst case.
 * There is no disk cache on purpose: starters.js argues at length against
 * baking a second copy of the corpus to disk, and a cold cache costs a few
 * tens of milliseconds once.
 */
import {
  normalise, topicOf, tooClose,
} from "@williambrendel/llms/src/pipelines/answer/starters.js";
import { isProtected } from "@williambrendel/llms/src/pipelines/answer/protected.js";
import cosine from "@williambrendel/llms/src/utilities/math/cosine.js";

/**
 * How hard to push away from the question just answered, and from each
 * other. Both are the reason this is a follow-up list and not a second
 * search, so neither is small; neither is 1.0 either, or relevance stops
 * mattering and the three chips wander off the subject.
 *
 * Starting values, not measured ones — `npm --prefix server run
 * measure-followups` is what moves them, and prints what each costs.
 */
const LAMBDA_ASKED  = 0.45;
const LAMBDA_SPREAD = 0.35;

/**
 * How much of `steer` is the extracted context when there is one, the rest
 * being the cited material. Not 1.0: the context is two or three words off
 * a company's own description of itself, and on its own it pulls towards
 * whatever in the corpus sounds most like marketing. See the header.
 */
const CONTEXT_WEIGHT = 0.5;

/** Per-request ceiling on how many candidates are scored (and so embedded). */
const MAX_CANDIDATES = 60;

/** Documents, most-cited first, that contribute candidates. */
const MAX_DOCUMENTS = 4;

/**
 * At most this many chips from one document.
 *
 * Measured, and the reason this constant exists. The library takes one
 * question per document and that is an implicit diversity rule, a strong
 * one: different documents are different subjects. Scoring without it, on
 * 46 questions, mean pairwise cosine among the three chips went from 0.506
 * to 0.532 — the ranker found a relevant cluster inside one document and
 * spent all three slots in it, which is one chip wearing three coats. The
 * LAMBDA_SPREAD penalty did not stop it, because within a tight cluster
 * every candidate is similar to every other and the penalty is near-uniform.
 *
 * A hard cap does what the soft penalty could not. The penalty stays: it
 * still separates chips drawn from different documents.
 *
 * But it cannot be a cap that simply discards. Enforced by deletion it
 * under-filled: 105 chips offered where the library offered 126, and the
 * Stripe query — whose rows nearly all come from one document — fell to a
 * single chip. Three slots with one chip in them is worse than three
 * related chips. So a capped-out candidate is BENCHED, not dropped, and a
 * second pass fills from the bench if the first pass came up short.
 * Diversity when the corpus allows it, a full row of chips either way.
 */
const MAX_PER_DOCUMENT = 1;

const normaliseVec = (v) => {
  let sum = 0;
  for (let i = 0; i < v.length; ++i) sum += v[i] * v[i];
  const n = Math.sqrt(sum) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; ++i) out[i] = v[i] / n;
  return out;
};

/** Normalised sum. Null when nothing was supplied, so callers can branch. */
const blend = (parts) => {
  const live = parts.filter(p => p && p.vec && p.weight > 0);
  if (!live.length) return null;
  const dim = live[0].vec.length;
  const out = new Float32Array(dim);
  for (const { vec, weight } of live) {
    if (vec.length !== dim) continue;
    for (let i = 0; i < dim; ++i) out[i] += vec[i] * weight;
  }
  return normaliseVec(out);
};

/**
 * Which section of a document a cited row falls in. The library does this
 * inline in `followUps`; it is the same arithmetic, and it has to agree
 * with it or the two would draw from different pools and the A/B would be
 * measuring the pool rather than the ranking.
 */
const sectionOf = (doc, source) => {
  const start = Array.isArray(source?.range) ? source.range[0] : null;
  if (start === null) return -1;
  return doc.sections.findIndex(s => start >= s.start && start < s.end);
};

/**
 * @param {object} options
 * @param {Map} options.documents - `createStarters().documents`.
 * @param {(text: string) => Promise<Float32Array>} options.vectorize
 * @param {string[]} [options.neverSuggest=[]]
 * @param {number} [options.maxFollowUps=3]
 * @returns {{rank: Function, cacheSize: Function}}
 */
const createFollowUpRanker = ({
  documents,
  vectorize,
  neverSuggest = [],
  maxFollowUps = 3,
} = {}) => {
  const banned = new Set(neverSuggest.map(normalise));
  /** question → vector, for the life of the process. */
  const vectors = new Map();

  const vectorFor = async (text) => {
    const key = normalise(text);
    let v = vectors.get(key);
    if (!v) {
      v = normaliseVec(await vectorize(text));
      vectors.set(key, v);
    }
    return v;
  };

  /**
   * The pool: persisted questions of the uncited sections of the cited
   * documents, with every suppression the library applies.
   */
  const candidatesFrom = (sources, seen, topics) => {
    const weight = new Map();
    const citedAt = new Map();
    for (const source of sources || []) {
      const id = source?.documentId;
      const doc = id && documents.get(id);
      if (!doc) continue;
      weight.set(id, (weight.get(id) || 0) + 1);
      if (!citedAt.has(id)) citedAt.set(id, new Set());
      const index = sectionOf(doc, source);
      if (index >= 0) citedAt.get(id).add(index);
    }

    const ranked = [...weight.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_DOCUMENTS)
      .map(([id]) => id);

    const out = [];
    const wordsOf = new Map();
    for (const id of ranked) {
      const { sections } = documents.get(id);
      const cited = citedAt.get(id) || new Set();
      for (let index = 0; index < sections.length; ++index) {
        if (cited.has(index)) continue;
        const section = sections[index];
        if (banned.has(normalise(section.heading)) || isProtected(section.heading)) continue;
        for (const question of section.asked || []) {
          const key = normalise(question);
          if (seen.has(key) || banned.has(key)) continue;
          if (isProtected(question)) continue;
          if (topics.size && tooClose(question, topics, wordsOf)) continue;
          out.push({ question, documentId: id, section: index });
          if (out.length >= MAX_CANDIDATES) return out;
        }
      }
    }
    return out;
  };

  /**
   * @param {object} input
   * @param {{documentId?: string, range?: number[]}[]} input.sources - The cited rows.
   * @param {string[]} [input.alreadyAsked=[]] - Everything this visit has been through.
   * @param {string} input.asked - What the visitor actually typed.
   * @param {string} [input.context] - Extracted context, when a gate found one.
   * @returns {Promise<{questions: string[], scored: object[]}>} `questions` is
   *   what goes on the wire; `scored` is for the measurement script and the
   *   log, never for the page.
   */
  const rank = async ({ sources, alreadyAsked = [], asked = "", context = "" }) => {
    const seen = new Set();
    const topics = new Set();
    for (const q of alreadyAsked) {
      seen.add(normalise(q));
      const t = topicOf(q);
      if (t) topics.add(t);
    }
    if (asked) {
      seen.add(normalise(asked));
      const t = topicOf(asked);
      if (t) topics.add(t);
    }

    const candidates = candidatesFrom(sources, seen, topics);
    if (!candidates.length) return { questions: [], scored: [] };

    // The cited material, as one vector: the subject the answer came from.
    // `sectionText` on a retrieval row, `text` on an answer chunk's source:
    // app.js passes the latter, the measurement script the former, and a
    // ranker that silently read the wrong one would fall back to the asked
    // vector and score noise without ever saying so.
    const citedTexts = [...new Set((sources || [])
      .map(s => String(s?.sectionText ?? s?.text ?? "").trim())
      .filter(Boolean))].slice(0, 12);
    const citedVecs = await Promise.all(citedTexts.map(vectorFor));
    const citedVec = blend(citedVecs.map(vec => ({ vec, weight: 1 })));

    const askedVec = asked ? await vectorFor(asked) : null;
    const contextVec = context ? await vectorFor(context) : null;

    // See the header: never the asked vector, or the first two terms cancel.
    const steer = blend([
      { vec: contextVec, weight: contextVec ? CONTEXT_WEIGHT : 0 },
      { vec: citedVec, weight: contextVec ? 1 - CONTEXT_WEIGHT : 1 },
    ]) || askedVec;
    if (!steer) return { questions: [], scored: [] };

    const pool = [];
    for (const c of candidates) {
      const vec = await vectorFor(c.question);
      pool.push({
        ...c, vec,
        relevance: cosine(vec, steer),
        redundancy: askedVec ? cosine(vec, askedVec) : 0,
      });
    }

    const taken = [];
    const scored = [];
    const bench = [];

    /**
     * Greedy fill from `from`. `capped` applies MAX_PER_DOCUMENT and moves
     * the rest of a chosen document to the bench; the second pass runs with
     * it off, over the bench, so the slots get filled either way.
     */
    const fill = (from, capped) => {
      while (taken.length < maxFollowUps && from.length) {
        let best = -1;
        let bestScore = -Infinity;
        for (let i = 0; i < from.length; ++i) {
          const c = from[i];
          let spread = 0;
          for (const t of taken) spread = Math.max(spread, cosine(c.vec, t.vec));
          const score = c.relevance - LAMBDA_ASKED * c.redundancy - LAMBDA_SPREAD * spread;
          if (score > bestScore) { bestScore = score; best = i; }
        }
        if (best < 0) break;
        const chosen = from.splice(best, 1)[0];
        taken.push(chosen);
        scored.push({
          question: chosen.question,
          documentId: chosen.documentId,
          section: chosen.section,
          relevance: +chosen.relevance.toFixed(4),
          redundancy: +chosen.redundancy.toFixed(4),
          score: +bestScore.toFixed(4),
          fromBench: !capped,
        });
        // The topic guard applies between chosen chips too, not only against
        // the question: two chips on one topic is the failure this replaces.
        const t = topicOf(chosen.question);
        if (t) topics.add(t);

        if (!capped) continue;
        const fromSame = taken.filter(x => x.documentId === chosen.documentId).length;
        if (fromSame >= MAX_PER_DOCUMENT) {
          for (let i = from.length - 1; i >= 0; --i) {
            if (from[i].documentId === chosen.documentId) bench.push(...from.splice(i, 1));
          }
        }
      }
    };

    fill(pool, true);
    if (taken.length < maxFollowUps) fill(bench, false);

    return { questions: taken.map(c => c.question), scored };
  };

  return { rank, cacheSize: () => vectors.size };
};

export default createFollowUpRanker;
export { createFollowUpRanker, LAMBDA_ASKED, LAMBDA_SPREAD, CONTEXT_WEIGHT, MAX_CANDIDATES, MAX_DOCUMENTS, MAX_PER_DOCUMENT };
