import { log } from '@flashgate/common';

const SERVICE = 'inventory';

/**
 * Hold expiry worker (J4): every `intervalMs`, expire HELD holds past `expires_at` in batches of `batchSize`
 * (InventoryStore.expireBatch: seats back to AVAILABLE, hold EXPIRED, one `inventory-released` row each).
 * A tick keeps going while batches come back full, up to `maxBatchesPerTick`, so a burst of abandoned
 * checkouts drains quickly without one tick running forever. Safe to run in every inventory replica.
 */
export class HoldExpirer {
  /**
   * @param {import('./store.js').InventoryStore} store
   * @param {{ intervalMs?: number, batchSize?: number, maxBatchesPerTick?: number, onExpired?: (n: number) => void }} [opts]
   */
  constructor(store, { intervalMs = 1000, batchSize = 100, maxBatchesPerTick = 20, onExpired = () => {} } = {}) {
    this.store = store;
    this.intervalMs = intervalMs;
    this.batchSize = batchSize;
    this.maxBatchesPerTick = maxBatchesPerTick;
    this.onExpired = onExpired;
    this.timer = null;
  }

  /** One pass; returns how many holds it expired. */
  async tick() {
    let total = 0;
    for (let i = 0; i < this.maxBatchesPerTick; i++) {
      const released = await this.store.expireBatch(this.batchSize);
      total += released.length;
      if (released.length) this.onExpired(released.length);
      if (released.length < this.batchSize) break;
    }
    if (total) log(SERVICE, 'info', 'expired holds', { count: total });
    return total;
  }

  start() {
    const loop = async () => {
      try {
        await this.tick();
      } catch (err) {
        log(SERVICE, 'error', 'expiry tick failed', { message: err.message });
      }
      if (this.timer !== null) this.timer = setTimeout(loop, this.intervalMs);
    };
    this.timer = setTimeout(loop, 0);
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }
}
