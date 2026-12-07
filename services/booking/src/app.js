import { createApp, createDbMetrics, log } from '@flashgate/common';
import { BookingService, BookingError } from './bookings.js';

const SERVICE = 'booking';

/**
 * Build the booking HTTP app (contracts/openapi/booking.yaml). Only the gateway reaches it: the gateway has
 * already checked the admission token, so reserve trusts the body's userId/eventId. When the user is signed in
 * the gateway also sends X-User-Id (contracts/session.md), and pay/status then serve only that user's holds.
 * Separate from index.js so tests can inject Postgres, Redis and an inventory URL.
 * @param {{ pool: import('pg').Pool, redis: import('ioredis').Redis, inventoryUrl: string, holdTtlSeconds?: number,
 *           inventoryTimeoutMs?: number, idempotencyTtlSeconds?: number }} deps
 */
export function buildApp({ pool, redis, inventoryUrl, holdTtlSeconds, inventoryTimeoutMs, idempotencyTtlSeconds }) {
  const { app, registry, client } = createApp(SERVICE);
  const db = createDbMetrics(registry);
  const bookings = new BookingService({ pool, redis, inventoryUrl, holdTtlSeconds, inventoryTimeoutMs, idempotencyTtlSeconds, track: db.track });

  const requests = new client.Counter({
    name: 'booking_requests_total',
    help: 'Reserve and pay requests by outcome (created, replayed, sold_out, hold_not_payable, ...)',
    labelNames: ['action', 'outcome'],
    registers: [registry],
  });

  const handle = (action, fn) => async (req, res) => {
    try {
      const result = await fn(req, res);
      if (result) {
        requests.inc({ action, outcome: result.replayed ? 'replayed' : 'created' });
        res.status(result.status).json(result.body);
      }
    } catch (err) {
      requests.inc({ action, outcome: err instanceof BookingError ? err.code : 'error' });
      if (err instanceof BookingError) return res.status(err.status).json({ error: err.code, message: err.message });
      log(SERVICE, 'error', 'unhandled', { action, message: err.message, code: err.code });
      if (!res.headersSent) res.status(500).json({ error: 'internal_error' });
    }
  };

  app.post('/bookings/reserve', handle('reserve', (req) => {
    const { eventId, userId, quantity } = req.body ?? {};
    return bookings.reserve({
      eventId, userId, quantity, idempotencyKey: req.get('Idempotency-Key'), queueToken: req.get('X-Admission-Queue-Token'),
    });
  }));

  app.post('/bookings/:holdId/pay', handle('pay', (req) => bookings.pay(req.params.holdId, {
    idempotencyKey: req.get('Idempotency-Key'),
    paymentMethod: req.body?.paymentMethod,
    userId: req.get('X-User-Id'),
  })));

  // The signed-in user's bookings (#168). Only X-User-Id names the user: the gateway sets it from the session.
  app.get('/bookings', handle('list', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await bookings.listForUser({ userId: req.get('X-User-Id'), limit: req.query.limit }));
  }));

  app.get('/bookings/:holdId', handle('status', async (req, res) => {
    res.json(await bookings.get(req.params.holdId, { userId: req.get('X-User-Id') }));
  }));

  return { app, bookings };
}
