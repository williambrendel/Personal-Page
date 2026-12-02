/**
 * Can this process actually call Claude?
 *
 * ── Why this exists ──────────────────────────────────────────────────────
 *
 * Between 2026-11-19 and 2026-12-02 every model-backed answer on this API
 * returned CONFIG.FALLBACK. The key in SSM had started being rejected — the
 * box reached api.anthropic.com in 0.11s and got HTTP 401. `/health` reported
 * `ok` for all eleven days, because it reports that the process is up and
 * the corpus is loaded, and neither of those had changed. The outage was
 * found because William looked at his own page.
 *
 * Nothing on the page is a signal either: canned greetings and chip replies
 * answer in ~0.18s without touching Claude, so the site stays lively while
 * being completely unable to answer anything asked of it.
 *
 * So: make one real call, on a timer, and remember what happened.
 *
 * ── Why it is NOT part of /health ────────────────────────────────────────
 *
 * /usr/local/bin/personal-page-healthcheck runs every two minutes and does:
 *
 *     curl -fsS --max-time 8 localhost:3002/health | grep -q '"ok":true'
 *     ... twice, then: systemctl restart personal-page
 *
 * That is layer 5 of DEPLOY.md's reliability stack and it exists to catch a
 * wedged event loop. If `ok` went false when Claude was unreachable, a dead
 * API key would restart this service every two minutes forever — and a
 * restart cannot fix a rejected key, so it would never stop. Worse than the
 * silent failure it replaced, and harder to diagnose.
 *
 * Liveness and dependency health are different questions with different
 * remedies. `/health` keeps answering the first one and keeps its contract
 * exactly. This answers the second, and `/health/model` is where something
 * that pages a human looks. Nothing that restarts anything reads it.
 *
 * ── Why auth failures are not debounced ──────────────────────────────────
 *
 * A 429 or a 502 is weather: retry and it passes. A 401 is the failure this
 * module was written for, it does not heal on its own, and every minute it
 * goes unreported is a minute of visitors getting the fallback. So a
 * transient failure needs `failureThreshold` in a row before it counts, and
 * an auth failure counts immediately.
 */
import run from "@williambrendel/llms/src/claude/run.js";

/** Auth and permission. These never clear by waiting. */
const FATAL_STATUS = new Set([401, 403]);

/**
 * @param {object} options
 * @param {object} options.config - A model config, normally CONFIG.HAIKU55.
 *   Used as-is apart from the overrides below, so the probe exercises the
 *   same key and the same model id the answer path uses — a probe against a
 *   different key proves nothing about this one.
 * @param {string} [options.prompt="Reply with the single word: ok"]
 * @param {number} [options.intervalMs=300000] - 5 minutes. 288 calls a day of
 *   ~20 tokens is a rounding error against one visitor's question, and it
 *   bounds how long the 11-day failure could have run to one interval.
 * @param {number} [options.timeoutMs=20000]
 * @param {number} [options.failureThreshold=2] - Consecutive transient
 *   failures before unhealthy.
 * @param {number} [options.graceMs=60000] - How long "not checked yet" counts
 *   as healthy after start, so a cold boot does not alarm.
 * @param {{log: Function, error: Function}} [options.logger=console]
 * @returns {{start: Function, stop: Function, check: Function,
 *            snapshot: Function, healthy: Function}}
 */
const createModelProbe = ({
  config,
  prompt = "Reply with the single word: ok",
  intervalMs = 300_000,
  timeoutMs = 20_000,
  failureThreshold = 2,
  graceMs = 60_000,
  logger = console,
} = {}) => {
  // max_tokens 4, thinking off, no retries.
  //
  // Four tokens because one leaves no room for a reply at all on a model
  // that may emit a leading block; four still costs nothing. Retries off
  // because this is the thing that reports failure — a config that quietly
  // succeeds on the third attempt is hiding exactly what we came to measure.
  // The answer path keeps its own maxRetries; a visitor should get retries.
  const probeConfig = Object.freeze({
    ...config,
    max_tokens: 4,
    thinking: undefined,
    maxRetries: 0,
  });

  const startedAt = Date.now();
  let timer = null;
  let inFlight = null;

  const state = {
    ok: null,                  // null until the first check returns
    reason: null,              // "auth" | "transient" | null
    status: null,              // HTTP status, when there was one
    detail: null,              // one short line, safe to serve publicly
    checkedAt: null,
    latencyMs: null,
    lastSuccessAt: null,
    consecutiveFailures: 0,
    checks: 0,
  };

  /** Never let a key, a token or a stack trace reach the response body. */
  const brief = (err) => String(err?.message || err || "unknown")
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]")
    .slice(0, 160);

  const announce = (nowHealthy, was) => {
    if (nowHealthy === was) return;
    if (nowHealthy) logger.log(`model probe: recovered after ${state.consecutiveFailures} failure(s)`);
    else logger.error(`model probe: UNHEALTHY — ${state.reason} ${state.status ?? ""} ${state.detail ?? ""}`.trim());
  };

  /**
   * One real call. Never throws: a probe that can take the process down is a
   * new way to fail, not a check.
   *
   * @returns {Promise<object>} the snapshot after this check
   */
  const check = async () => {
    if (inFlight) return inFlight;      // an interval must not stack on a slow call
    const was = healthy();
    const t0 = Date.now();

    inFlight = (async () => {
      try {
        await Promise.race([
          run(probeConfig, prompt),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`no response in ${timeoutMs}ms`)), timeoutMs).unref()),
        ]);
        state.ok = true;
        state.reason = null;
        state.status = null;
        state.detail = null;
        state.consecutiveFailures = 0;
        state.lastSuccessAt = new Date().toISOString();
      } catch (err) {
        const status = typeof err?.status === "number" ? err.status : null;
        state.ok = false;
        state.status = status;
        state.reason = FATAL_STATUS.has(status) ? "auth" : "transient";
        state.detail = brief(err);
        state.consecutiveFailures += 1;
      } finally {
        state.checks += 1;
        state.latencyMs = Date.now() - t0;
        state.checkedAt = new Date().toISOString();
        inFlight = null;
      }
      announce(healthy(), was);
      return snapshot();
    })();

    return inFlight;
  };

  /**
   * Is the answer path believed to work right now?
   *
   * @returns {boolean}
   */
  const healthy = () => {
    if (state.ok === true) return true;
    if (state.ok === null) return Date.now() - startedAt < graceMs;  // still booting
    if (state.reason === "auth") return false;                       // never weather
    return state.consecutiveFailures < failureThreshold;
  };

  /**
   * @returns {object} plain JSON, safe to serve publicly — no key, no stack.
   */
  const snapshot = () => ({
    ok: healthy(),
    lastCheck: state.ok,
    reason: state.reason,
    status: state.status,
    detail: state.detail,
    checkedAt: state.checkedAt,
    ageSeconds: state.checkedAt ? Math.round((Date.now() - Date.parse(state.checkedAt)) / 1000) : null,
    latencyMs: state.latencyMs,
    lastSuccessAt: state.lastSuccessAt,
    consecutiveFailures: state.consecutiveFailures,
    checks: state.checks,
    model: probeConfig.model,
    intervalSeconds: Math.round(intervalMs / 1000),
  });

  /**
   * Check now, then every `intervalMs`. The timer is unref'd: this must never
   * be the reason the process stays alive during a drain.
   */
  const start = () => {
    if (timer) return;
    check();
    timer = setInterval(check, intervalMs);
    timer.unref();
  };

  const stop = () => { clearInterval(timer); timer = null; };

  return { start, stop, check, snapshot, healthy };
};

const modelProbe = Object.freeze({ createModelProbe });
export default modelProbe;
export { modelProbe as "module.exports" };
export { createModelProbe };
