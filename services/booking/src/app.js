import { createApp, createDbMetrics, log } from '@flashgate/common';
import { BookingService, BookingError } from './bookings.js';
import { TicketService } from './tickets.js';

const SERVICE = 'booking';
export const DEV_TICKET_CODE_SECRET = 'dev-only-ticket-secret';

/**
 * Build the booking HTTP app (contracts/openapi/booking.yaml). Only the gateway reaches it: the gateway has
 * already checked the admission token, so reserve trusts the body's userId/eventId. When the user is signed in
 * the gateway also sends X-User-Id (contracts/session.md), and pay/status then serve only that user's holds.
 * Separate from index.js so tests can inject Postgres, Redis and an inventory URL.
 * @param {{ pool: import('pg').Pool, redis: import('ioredis').Redis, inventoryUrl: string, holdTtlSeconds?: number,
 *           inventoryTimeoutMs?: number, idempotencyTtlSeconds?: number, ticketCodeSecret?: string,
 *           doorScannerKey?: string }} deps
 *   ticketCodeSecret signs the rotating ticket codes (#145); without doorScannerKey the door check is off.
 */
export function buildApp({
  pool, redis, inventoryUrl, holdTtlSeconds, inventoryTimeoutMs, idempotencyTtlSeconds,
  ticketCodeSecret = DEV_TICKET_CODE_SECRET, doorScannerKey,
}) {
  const { app, registry, client } = createApp(SERVICE);
  const db = createDbMetrics(registry);
  const bookings = new BookingService({ pool, redis, inventoryUrl, holdTtlSeconds, inventoryTimeoutMs, idempotencyTtlSeconds, track: db.track });
  const tickets = new TicketService({ pool, secret: ticketCodeSecret, doorScannerKey, track: db.track });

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
        requests.inc({ action, outcome: result.outcome ?? (result.replayed ? 'replayed' : 'created') });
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

  app.get('/bookings/:holdId', handle('status', async (req, res) => {
    res.json(await bookings.get(req.params.holdId, { userId: req.get('X-User-Id') }));
  }));

  // Rotating ticket codes (#145): only the signed-in owner (X-User-Id) of a CONFIRMED booking. Never cached: a code
  // is good for one 15-second window.
  app.get('/bookings/:holdId/tickets', handle('tickets', (req, res) => {
    res.set('Cache-Control', 'no-store');
    return tickets.tickets(req.params.holdId, { userId: req.get('X-User-Id') });
  }));

  // Door check (#145): { code } from the scanner, which proves itself with X-Door-Key. Outcome valid / malformed /
  // invalid / expired / not_sold in booking_requests_total{action="check_in"}.
  app.post('/bookings/check-in', handle('check_in', (req) => tickets.checkIn({ code: req.body?.code, doorKey: req.get('X-Door-Key') })));

  return { app, bookings, tickets };
}
