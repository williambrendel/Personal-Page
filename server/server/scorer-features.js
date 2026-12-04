/**
 * @file scorer-features.js
 * @description The scorer's features, in ONE place.
 *
 * Training and serving must compute features identically or the model is
 * being fed something it never learned on. That failure is quiet — no
 * error, just a model that performs worse in production than it did in
 * the harness — so there is exactly one implementation and both callers
 * import it. `measure-scorer.js` and `train-scorer.js` reach it through
 * the same `extract()` the request path uses.
 *
 * ── Serve-safe by construction ─────────────────────────────────────────
 *
 * Every input here is something the production retrieval call already
 * returns. That is a deliberate restriction, and it cost a feature:
 * `nAbove` — hits above the floor BEFORE the row cap — carried real
 * signal, and measurably so, but `retrieve()` returns at most
 * MAX_OUTPUT_ROWS, so a server could not compute it without retrieving
 * deeper than the answer needs. Keeping it would have trained the model
 * on a number the request path cannot produce.
 *
 * Measured cost of dropping it, over 12 group-to-fold assignments, as
 * failures caught at a matched budget of needless escalation:
 *
 *   budget   with nAbove        without (what ships)
 *   <= 10%   -1 pts  [-4,+4]    -2 pts  [-12,+4]
 *   <= 20%   +9 pts  [+7,+13]   +6 pts  [ -1,+11]
 *   <= 30%  +14 pts [+12,+17]  +14 pts  [+10,+18]
 *
 * So the 20% operating point stops being a finding without it — its worst
 * split goes negative — while 30% survives intact. If the 20% point is
 * ever wanted, the way to get it back is to retrieve deeper than the
 * prompt uses and pass the uncapped count in, NOT to train on it and hope.
 *
 * ── What each feature is for ───────────────────────────────────────────
 *
 * Height alone was the incumbent and the thing to beat: top1's ranking
 * AUC is 0.739, and the distributions it has to separate overlap badly
 * (found p50 0.767 vs not-found p90 0.775). The rest of these exist
 * because "how high" and "how clearly" are different questions.
 */

/**
 * Feature order is part of the model file. Changing it invalidates stored
 * coefficients, so `train-scorer` writes these names alongside the weights
 * and the runtime refuses a model whose names do not match.
 */
export const FEATURE_NAMES = Object.freeze([
  "top1", "margin", "margin3", "lift", "nKept",
  "concentration", "distinct", "nSeg", "segMax", "segMin", "words",
]);

/**
 * @param {object} o
 * @param {{documentId: string, score: number}[]} o.rows  what the answer
 *   gets: already floored and capped, in descending score order.
 * @param {number[]} o.segTops  per-segment top score, 0 for a segment that
 *   retrieved nothing. Empty for an unsegmented query.
 * @param {number} o.nSeg  segment count.
 * @param {number} o.words  word count of the query the person typed.
 * @returns {Record<string, number>} one value per FEATURE_NAMES entry.
 */
export const extract = ({ rows = [], segTops = [], nSeg = 1, words = 0 } = {}) => {
  const s = (i) => (rows.length > i ? rows[i].score : 0);
  const top1 = s(0);
  const mean = rows.length
    ? rows.reduce((t, r) => t + r.score, 0) / rows.length
    : 0;
  const ids = rows.map(r => r.documentId);
  const topId = ids[0] ?? null;

  return {
    // How high the best match scored. The incumbent signal.
    top1,
    // How clearly it won. A flat field — twelve rows inside a few
    // hundredths, no standout — is the shape the recruiter queries showed
    // even when retrieval returned a full set, and it is invisible to top1.
    margin: top1 - s(1),
    margin3: top1 - s(2),
    // The same idea against the whole kept set rather than one rival.
    lift: top1 - mean,
    // How much survived the floor. Saturating the cap and scraping two rows
    // are different situations at the same top score.
    nKept: rows.length,
    // Agreement. Several chunks of ONE document ranking highly is a
    // different kind of confidence from one chunk each of several.
    concentration: rows.length
      ? ids.filter(i => i === topId).length / rows.length
      : 0,
    distinct: new Set(ids).size,
    // Shape of the partition. nSeg's own AUC is 0.479 — below chance, so it
    // says nothing alone — but it is kept because it conditions the two
    // below: a weak segMin means something different across one segment
    // than across four.
    nSeg,
    segMax: segTops.length ? Math.max(...segTops) : 0,
    segMin: segTops.length ? Math.min(...segTops) : 0,
    words,
  };
};

/** Features as a plain array in FEATURE_NAMES order, for the dot product. */
export const vector = (feats) => FEATURE_NAMES.map(n => feats[n] ?? 0);

/**
 * Per-segment top scores from what `retrieve()` hands back.
 * Kept here so training and serving derive them the same way.
 */
export const segTopsOf = (perSegmentHits = [], floor = 0) =>
  perSegmentHits.map((hits) => {
    const ok = (hits ?? []).filter(h => (h?.score ?? 0) >= floor);
    return ok.length ? Math.max(...ok.map(h => h.score)) : 0;
  });

export default extract;
