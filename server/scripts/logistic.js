/**
 * @file logistic.js
 * @description Logistic regression, shared by the scorer's measurement and
 * its training so the measured model and the shipped model are the same
 * model.
 *
 * Deliberately small and dependency-free. The scorer has eleven features
 * and 346 rows; anything more capable would be fitting noise, and a
 * training dependency is a thing to keep current for no benefit.
 *
 * Plain batch gradient descent with L2. Features are standardised on the
 * TRAINING rows only — standardising over train and test together leaks
 * the test distribution into the fit, which inflates held-out numbers in a
 * way that is easy to miss and hard to explain later.
 */

/**
 * @param {Record<string, number>[]} rows  feature objects, each with `y`.
 * @param {string[]} names  feature order; also the model's identity.
 * @returns {{score: (r: object) => number, model: object}}
 */
export const fitLogistic = (rows, names, { steps = 4000, lr = 0.1, l2 = 1e-3 } = {}) => {
  const mu = {}, sd = {};
  for (const n of names) {
    const v = rows.map(r => r[n]);
    mu[n] = v.reduce((t, x) => t + x, 0) / v.length;
    const varr = v.reduce((t, x) => t + (x - mu[n]) ** 2, 0) / v.length;
    // A constant feature has zero variance; 1 keeps it at zero after
    // centring instead of producing NaN.
    sd[n] = Math.sqrt(varr) || 1;
  }

  const X = rows.map(r => names.map(n => (r[n] - mu[n]) / sd[n]));
  const y = rows.map(r => r.y);
  const w = new Array(names.length).fill(0);
  let b = 0;

  for (let s = 0; s < steps; s++) {
    const gw = new Array(names.length).fill(0);
    let gb = 0;
    for (let i = 0; i < X.length; i++) {
      const z = b + X[i].reduce((t, x, j) => t + x * w[j], 0);
      const p = 1 / (1 + Math.exp(-z));
      const e = p - y[i];
      for (let j = 0; j < w.length; j++) gw[j] += e * X[i][j];
      gb += e;
    }
    for (let j = 0; j < w.length; j++) w[j] -= lr * (gw[j] / X.length + l2 * w[j]);
    b -= lr * (gb / X.length);
  }

  const model = { names: [...names], mu, sd, w: [...w], b };
  return { score: (r) => predict(model, r), model };
};

/**
 * Apply a fitted model. The runtime path uses this and nothing else — no
 * fitting code reaches production.
 */
export const predict = (model, feats) => {
  const { names, mu, sd, w, b } = model;
  let z = b;
  for (let j = 0; j < names.length; j++) {
    const n = names[j];
    z += (((feats[n] ?? 0) - mu[n]) / sd[n]) * w[j];
  }
  return 1 / (1 + Math.exp(-z));
};

export default fitLogistic;
