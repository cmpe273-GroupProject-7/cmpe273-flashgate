import { log } from '@flashgate/common';

const SERVICE = 'admission';

/**
 * Fixed-rate admission loop (T1). Every tick each event earns rate * elapsed seconds of credit and admits
 * floor(credit) users. Credit is not banked while the queue is empty, so a quiet period never turns into a
 * burst. T4 replaces the fixed rate with a token bucket + bounded in-flight; T7 feeds it real DB metrics.
 */
export class AdmissionController {
  /**
   * @param {import('./admitter.js').Admitter} admitter
   * @param {{ rate: number, maxBatch?: number, tickMs?: number, discoverEveryMs?: number,
   *           events?: string[], metrics?: { admitted: any, rate: any }, now?: () => number }} opts
   */
  constructor(admitter, { rate, maxBatch = 500, tickMs = 200, discoverEveryMs = 5000, events = [], metrics, now = Date.now }) {
    this.admitter = admitter;
    this.rate = rate;
    this.maxBatch = maxBatch;
    this.tickMs = tickMs;
    this.discoverEveryMs = discoverEveryMs;
    this.fixedEvents = events;
    this.metrics = metrics;
    this.now = now;
    this.credit = new Map();
    this.events = new Set(events);
    this.lastTick = now();
    this.lastDiscover = -Infinity;
    this.timer = null;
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

    let total = 0;
    for (const eventId of this.events) {
      const credit = Math.min(this.maxBatch, (this.credit.get(eventId) ?? 0) + this.rate * elapsed);
      const n = Math.floor(credit);
      const { admitted, dropped } = await this.admitter.admit(eventId, n);
      // Spend what was used; if the queue ran dry, forget the rest instead of saving it up.
      this.credit.set(eventId, admitted + dropped < n ? 0 : credit - n);
      await this.admitter.setRate(eventId, this.rate);
      this.metrics?.rate.set({ event: eventId }, this.rate);
      if (admitted) this.metrics?.admitted.inc({ event: eventId }, admitted);
      total += admitted;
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
