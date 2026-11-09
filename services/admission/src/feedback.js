/**
 * Feedback inputs for the adaptive admission rate (T4).
 *
 * A feedback source has one method, `sample()`, that returns (or resolves to) a factor in [0, 1]:
 * 1 means "downstream is healthy, admit at the base rate", 0 means "downstream is drowning, admit at the
 * minimum rate". The controller turns it into a rate with `rateFor()` below. T7 adds a Prometheus-backed
 * source that derives the factor from booking/inventory metrics (contracts/metrics.md); until then the
 * factor is static.
 */

const clamp01 = (x) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 1);

export class StaticFeedback {
  constructor(factor = 1) { this.factor = clamp01(factor); }
  set(factor) { this.factor = clamp01(factor); }
  sample() { return this.factor; }
}

/** rate = minRate + (baseRate - minRate) * factor, so a factor of 0 still lets the line move. */
export function rateFor(factor, { baseRate, minRate = 0 }) {
  const lo = Math.min(minRate, baseRate);
  return lo + (baseRate - lo) * clamp01(factor);
}
