import { log } from '@flashgate/common';

/**
 * Feedback inputs for the adaptive admission rate (T4, T7).
 *
 * A feedback source has one method, `sample()`, that returns (or resolves to) a factor in [0, 1]:
 * 1 means "downstream is healthy, admit at the base rate", 0 means "downstream is drowning, admit at the
 * minimum rate". The controller turns it into a rate with `rateFor()` below. If `sample()` throws, the
 * controller keeps its current rate.
 *
 *   StaticFeedback      fixed factor (ADMIT_FEEDBACK_FACTOR); used when PROMETHEUS_URL is unset.
 *   PrometheusFeedback  derives the factor from booking/inventory metrics via the Prometheus HTTP API (T7).
 */

const SERVICE = 'admission';
const clamp01 = (x) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 1);

export class StaticFeedback {
  constructor(factor = 1) { this.factor = clamp01(factor); }
  set(factor) { this.factor = clamp01(factor); }
  sample() { return this.factor; }
  describe() { return { source: 'static', factor: this.factor }; }
}

/** rate = minRate + (baseRate - minRate) * factor, so a factor of 0 still lets the line move. */
export function rateFor(factor, { baseRate, minRate = 0 }) {
  const lo = Math.min(minRate, baseRate);
  return lo + (baseRate - lo) * clamp01(factor);
}

/**
 * The four signals from contracts/metrics.md, verbatim. `ok`/`bad` are the default thresholds: at or below
 * `ok` a signal scores 1, at or above `bad` it scores 0, linear in between.
 */
export const SIGNALS = {
  dbP95Seconds: {
    query: 'histogram_quantile(0.95, sum by (le) (rate(db_query_duration_seconds_bucket{service=~"booking|inventory"}[30s])))',
    ok: 0.1, bad: 0.5,
  },
  dbErrorsPerSecond: {
    query: 'sum(rate(db_query_errors_total{service=~"booking|inventory"}[30s]))',
    ok: 0.1, bad: 2,
  },
  dbInflight: {
    query: 'sum(db_inflight_queries{service=~"booking|inventory"})',
    ok: 10, bad: 40, // PG_POOL_MAX is 10 per service: past ~10 queries are queueing for a connection
  },
  booking5xxRatio: {
    query: 'sum(rate(http_request_duration_seconds_count{service="booking",status=~"5.."}[30s])) / sum(rate(http_request_duration_seconds_count{service="booking"}[30s]))',
    ok: 0.01, bad: 0.1,
  },
};

/** 1 at or below ok, 0 at or above bad, linear in between. */
export function scoreFor(value, { ok, bad }) {
  if (value <= ok) return 1;
  if (value >= bad) return 0;
  return (bad - value) / (bad - ok);
}

/**
 * Backpressure from real metrics (T7). Every `pollMs` it runs the four PromQL queries above in parallel,
 * scores each signal, and takes the worst one as the target factor. Between polls `sample()` returns the
 * cached factor, so only the tick that polls waits on Prometheus (at most `timeoutMs`).
 *
 * Moves fast down, slow up: a worse target is applied at once, a better one is approached by at most
 * `recoveryStep` per poll (default 0.2, so full speed comes back over ~5 healthy polls). That stops the rate
 * from flapping when the extra load it lets in pushes latency straight back up.
 *
 * Missing data never speeds admission up (contracts/metrics.md):
 *   - Prometheus unreachable, HTTP error, or a query error: the poll throws, the controller keeps its rate,
 *     and the cached factor stays as it was until the next poll.
 *   - A query with no series or a NaN (no traffic in the window, e.g. before the first sale): that signal
 *     keeps its last score; it starts at 1 so an idle system admits at the base rate.
 */
export class PrometheusFeedback {
  /**
   * @param {{ url: string, pollMs?: number, timeoutMs?: number, recoveryStep?: number,
   *           thresholds?: Record<string, { ok?: number, bad?: number }>,
   *           fetch?: typeof fetch, now?: () => number }} opts
   */
  constructor({
    url, pollMs = 5000, timeoutMs = 2000, recoveryStep = 0.2, thresholds = {},
    fetch = globalThis.fetch, now = Date.now,
  }) {
    if (!url) throw new Error('PrometheusFeedback needs a url');
    this.url = url.replace(/\/+$/, '');
    this.pollMs = pollMs;
    this.timeoutMs = timeoutMs;
    this.recoveryStep = recoveryStep > 0 ? recoveryStep : 1;
    this.fetch = fetch;
    this.now = now;
    this.signals = Object.fromEntries(Object.entries(SIGNALS).map(([name, s]) => {
      const t = thresholds[name] ?? {};
      const ok = Number.isFinite(t.ok) ? t.ok : s.ok;
      const bad = Number.isFinite(t.bad) ? t.bad : s.bad;
      if (!(bad > ok)) throw new Error(`backpressure threshold ${name}: bad (${bad}) must be above ok (${ok})`);
      return [name, { query: s.query, ok, bad }];
    }));
    this.factor = 1;
    this.readings = Object.fromEntries(Object.keys(this.signals).map((n) => [n, { value: null, score: 1 }]));
    this.lastPollAt = null;
    this.lastError = null;
    this.polling = null;
  }

  async sample() {
    const now = this.now();
    if (this.lastPollAt !== null && now - this.lastPollAt < this.pollMs) return this.factor;
    this.lastPollAt = now;
    this.polling ??= this.#poll().finally(() => { this.polling = null; });
    return this.polling;
  }

  async #poll() {
    let values;
    try {
      values = await Promise.all(Object.values(this.signals).map((s) => this.query(s.query)));
      this.lastError = null;
    } catch (err) {
      this.lastError = err.message;
      throw err;
    }
    let target = 1;
    Object.entries(this.signals).forEach(([name, s], i) => {
      const value = values[i];
      if (value !== null) this.readings[name] = { value, score: scoreFor(value, s) };
      target = Math.min(target, this.readings[name].score);
    });
    const before = this.factor;
    this.factor = target < this.factor ? target : Math.min(target, this.factor + this.recoveryStep);
    if (Math.abs(this.factor - before) >= 0.05) {
      log(SERVICE, 'info', 'backpressure factor changed', {
        from: round(before), to: round(this.factor), readings: this.describe().readings,
      });
    }
    return this.factor;
  }

  /** Runs one instant query; returns a number, or null when there is no usable data. Throws on errors. */
  async query(promql) {
    const res = await this.fetch(`${this.url}/api/v1/query?query=${encodeURIComponent(promql)}`, {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`prometheus HTTP ${res.status}`);
    const body = await res.json();
    if (body.status !== 'success') throw new Error(`prometheus query failed: ${body.error ?? body.status}`);
    const { resultType, result } = body.data ?? {};
    let raw;
    if (resultType === 'scalar') raw = result?.[1];
    else if (resultType === 'vector') raw = result?.[0]?.value?.[1];
    const value = Number(raw);
    return raw === undefined || !Number.isFinite(value) ? null : value;
  }

  describe() {
    return {
      source: 'prometheus',
      factor: round(this.factor),
      lastPollAt: this.lastPollAt === null ? null : new Date(this.lastPollAt).toISOString(),
      lastError: this.lastError,
      readings: Object.fromEntries(Object.entries(this.readings).map(([n, r]) => [n, {
        value: r.value === null ? null : round(r.value), score: round(r.score),
        ok: this.signals[n].ok, bad: this.signals[n].bad,
      }])),
    };
  }
}

const round = (x) => Math.round(x * 1000) / 1000;
