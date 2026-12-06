import { log } from '@flashgate/common';
import { StaticFeedback, rateFor } from './feedback.js';

const SERVICE = 'admission';

/**
 * Adaptive admission loop (T4): a token bucket per event, bounded by an in-flight cap.
 *
 * Every tick:
 *   1. rate = rateFor(feedback.sample()), between minRate and baseRate. The factor comes from booking/inventory
 *      DB metrics in Prometheus (PrometheusFeedback, T7) or a static value when PROMETHEUS_URL is unset.
 *   2. Each event's bucket gains rate * elapsed tokens, capped at `burst`. Bucket size is what bounds a burst
 *      after an idle period; with the default burst = baseRate that is at most one second's worth.
 *   3. n = min(floor(tokens), maxBatch, maxInflight - inflight). The Admitter enforces the cap again inside
 *      its Lua script, so concurrent admission replicas can't overshoot it either.
 *   4. Tokens are spent only for users actually admitted (or dropped as corrupt), so a full in-flight window
 *      or an empty queue leaves them in the bucket, up to `burst`.
 */
export class AdmissionController {
  /**
   * @param {import('./admitter.js').Admitter} admitter
   * @param {{ rate: number, minRate?: number, burst?: number, maxBatch?: number, tickMs?: number,
   *           discoverEveryMs?: number, events?: string[], feedback?: { sample(): number | Promise<number> },
   *           metrics?: { admitted: any, rate: any }, now?: () => number }} opts
   *   rate: base (maximum) rate in users/second; minRate: floor the feedback can push it down to.
   */
  constructor(admitter, {
    rate, minRate = 0, burst = rate, maxBatch = 500, tickMs = 200, discoverEveryMs = 5000,
    events = [], feedback = new StaticFeedback(1), metrics, now = Date.now,
  }) {
    this.admitter = admitter;
    this.baseRate = rate;
    this.minRate = minRate;
    this.burst = Math.max(1, burst);
    this.rate = rate;
    this.maxBatch = maxBatch;
    this.tickMs = tickMs;
    this.discoverEveryMs = discoverEveryMs;
    this.fixedEvents = events;
    this.feedback = feedback;
    this.metrics = metrics;
    this.now = now;
    this.tokens = new Map();
    this.events = new Set(events);
    this.lastTick = now();
    this.lastDiscover = -Infinity;
    this.timer = null;
  }

  async #updateRate() {
    let factor = 1;
    try {
      factor = await this.feedback.sample();
    } catch (err) {
      // A broken feedback source must never speed admission up: keep the current rate.
      log(SERVICE, 'warn', 'feedback sample failed, keeping rate', { message: err.message });
      return this.rate;
    }
    this.rate = rateFor(factor, { baseRate: this.baseRate, minRate: this.minRate });
    return this.rate;
  }

  /** One pass over all known events. Exposed for tests; the loop calls it every tickMs. */
  async tick() {
    const now = this.now();
    const elapsed = Math.max(0, now - this.lastTick) / 1000;
    this.lastTick = now;

    if (this.fixedEvents.length === 0 && now - this.lastDiscover >= this.discoverEveryMs) {
      this.lastDiscover = now;
      for (const e of await this.admitter.discoverEvents()) this.events.add(e);
    }

    const rate = await this.#updateRate();
    let total = 0;
    for (const eventId of this.events) {
      const tokens = Math.min(this.burst, (this.tokens.get(eventId) ?? 0) + rate * elapsed);
      const room = Number.isFinite(this.admitter.maxInflight)
        ? Math.max(0, this.admitter.maxInflight - (await this.admitter.inflight(eventId)))
        : Infinity;
      const n = Math.min(Math.floor(tokens), this.maxBatch, room);
      const { admitted, dropped } = await this.admitter.admit(eventId, n);
      this.tokens.set(eventId, Math.max(0, tokens - admitted - dropped));
      await this.admitter.setRate(eventId, rate);
      this.metrics?.rate.set({ event: eventId }, rate);
      if (admitted) this.metrics?.admitted.inc({ event: eventId }, admitted);
      total += admitted;
      // Stop visiting an event once nobody waits and nobody holds a slot (a sold-out, finished or junk event):
      // otherwise every event ever joined costs Redis calls on every tick (#117). A new join brings it back at the
      // next discovery. Events named in ADMISSION_EVENTS are always kept.
      if (this.fixedEvents.length === 0 && admitted === 0
        && (await this.admitter.depth(eventId)) === 0 && (await this.admitter.inflight(eventId)) === 0) {
        this.events.delete(eventId);
        this.tokens.delete(eventId);
      }
    }
    return total;
  }

  start() {
    const loop = async () => {
      try {
        await this.tick();
      } catch (err) {
        log(SERVICE, 'error', 'tick failed', { message: err.message });
      }
      this.timer = setTimeout(loop, this.tickMs);
    };
    this.lastTick = this.now();
    loop();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }
}
