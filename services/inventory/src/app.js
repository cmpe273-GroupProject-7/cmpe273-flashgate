import { createApp, createDbMetrics, log } from '@flashgate/common';
import { InventoryStore, InventoryError } from './store.js';
import { HoldExpirer } from './expirer.js';
import { TicketTransfers } from './transfers.js';

const SERVICE = 'inventory';

/**
 * Build the inventory HTTP app and its hold expiry worker (not started; index.js starts it). Internal API for
 * booking and saga (contracts/openapi/inventory.yaml); not exposed through the gateway.
 * Separate from index.js so tests can inject a pg pool.
 * @param {{ pool: import('pg').Pool, holdTtlSeconds?: number, expiryIntervalMs?: number, expiryBatchSize?: number,
 *           transferLimit?: number }} deps  transferLimit: face-value transfers allowed per ticket (#145)
 */
export function buildApp({ pool, holdTtlSeconds = 300, expiryIntervalMs, expiryBatchSize, transferLimit }) {
  const { app, registry, client } = createApp(SERVICE);
  const db = createDbMetrics(registry);
  const store = new InventoryStore(pool, { holdTtlSeconds, track: db.track });
  const transfers = new TicketTransfers(pool, { limit: transferLimit, track: db.track });

  const expired = new client.Counter({
    name: 'inventory_holds_expired_total',
    help: 'Holds the expiry worker released because nobody paid in time',
    registers: [registry],
  });
  const expirer = new HoldExpirer(store, { intervalMs: expiryIntervalMs, batchSize: expiryBatchSize, onExpired: (n) => expired.inc(n) });

  const holdRequests = new client.Counter({
    name: 'inventory_hold_requests_total',
    help: 'Hold requests by outcome (held, replayed, sold_out, ...)',
    labelNames: ['outcome'],
    registers: [registry],
  });

  const handle = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof InventoryError) return res.status(err.status).json({ error: err.code, message: err.message });
      log(SERVICE, 'error', 'unhandled', { message: err.message, code: err.code });
      if (!res.headersSent) res.status(500).json({ error: 'internal_error' });
    }
  };

  // { eventId, userId, quantity, holdId, ttlSeconds?, idempotencyKey? } -> 201 new hold, 200 replay of the same holdId
  app.post('/inventory/holds', handle(async (req, res) => {
    let hold;
    try {
      hold = await store.hold(req.body ?? {});
    } catch (err) {
      holdRequests.inc({ outcome: err instanceof InventoryError ? err.code : 'error' });
      throw err;
    }
    const { replayed, ...body } = hold;
    holdRequests.inc({ outcome: replayed ? 'replayed' : 'held' });
    res.status(replayed ? 200 : 201).json(body);
  }));

  // Face-value transfer (#145): { fromUserId, toUserId, priceCents? } -> 200 with the new owner, also on a retry.
  // Booking passes the signed-in owner as fromUserId. Outcomes in inventory_ticket_transfers_total.
  const transferCount = new client.Counter({
    name: 'inventory_ticket_transfers_total',
    help: 'Face-value ticket transfers (#145) by outcome (transferred, replayed, transfer_limit_reached, ...)',
    labelNames: ['outcome'],
    registers: [registry],
  });
  app.post('/inventory/tickets/:ticketId/transfer', handle(async (req, res) => {
    let result;
    try {
      result = await transfers.transfer(req.params.ticketId, req.body ?? {});
    } catch (err) {
      transferCount.inc({ outcome: err instanceof InventoryError ? err.code : 'error' });
      throw err;
    }
    const { replayed, ...body } = result;
    transferCount.inc({ outcome: replayed ? 'replayed' : 'transferred' });
    res.json(body);
  }));

  app.get('/inventory/holds/:holdId', handle(async (req, res) => {
    res.json(await store.get(req.params.holdId));
  }));

  // { paymentId? } stored on the booking row
  app.post('/inventory/holds/:holdId/confirm', handle(async (req, res) => {
    res.json(await store.confirm(req.params.holdId, { paymentId: req.body?.paymentId }));
  }));

  // { reason?: PAYMENT_FAILED | PAYMENT_TIMEOUT | EXPIRED | CANCELLED } (default CANCELLED)
  app.post('/inventory/holds/:holdId/release', handle(async (req, res) => {
    const { replayed, ...body } = await store.release(req.params.holdId, { reason: req.body?.reason });
    res.json(body);
  }));

  return { app, store, expirer };
}
