import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { createApp } from '@flashgate/common';

export const REDIS_URL = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://localhost:6379';

/** Returns a connected client, or null if Redis isn't reachable (tests then skip instead of failing). */
export async function tryConnect() {
  const r = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
  r.on('error', () => {});
  try {
    await r.connect();
    await r.ping();
    return r;
  } catch {
    r.disconnect();
    return null;
  }
}

/** Start `app` on a random port; returns { base, close }. */
export function listen(app) {
  const server = app.listen(0);
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Stand-in for the booking service (J3 is not built yet): records every call and, like the real one,
 * replays the same hold for a repeated Idempotency-Key. `delayMs` makes reserve slow (timeout tests).
 */
export function stubBooking({ delayMs = 0 } = {}) {
  const { app } = createApp('booking-stub');
  const calls = [];
  const holds = new Map();
  app.post('/bookings/reserve', async (req, res) => {
    calls.push({ path: req.path, headers: req.headers, body: req.body });
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const key = req.headers['idempotency-key'];
    if (!holds.has(key)) holds.set(key, { holdId: randomUUID(), ticketIds: ['1'], expiresAt: new Date(Date.now() + 300_000).toISOString() });
    res.status(201).json(holds.get(key));
  });
  app.post('/bookings/:holdId/pay', (req, res) => {
    calls.push({ path: req.path, headers: req.headers, body: req.body });
    if (req.params.holdId === 'missing') return res.status(404).json({ error: 'hold_not_found' });
    res.status(202).json({ holdId: req.params.holdId, status: 'PAYMENT_PENDING' });
  });
  app.get('/bookings/:holdId', (req, res) => {
    calls.push({ path: req.path, headers: req.headers });
    res.json({ holdId: req.params.holdId, status: 'HELD' });
  });
  app.get('/bookings/:holdId/tickets', (req, res) => {
    calls.push({ path: req.path, headers: req.headers });
    res.json({ holdId: req.params.holdId, periodSeconds: 15, tickets: [{ ticketId: '1', seatLabel: 'GA-1', code: 'FG1.1.1.AAAAAAAAAAAAAAAA' }] });
  });
  app.post('/bookings/check-in', (req, res) => {
    calls.push({ path: req.path, headers: req.headers, body: req.body });
    if (req.headers['x-door-key'] !== 'door-key') return res.status(401).json({ error: 'invalid_door_key' });
    res.json({ valid: true, ticketId: '1' });
  });
  app.get('/tickets', (req, res) => {
    calls.push({ path: req.path, headers: req.headers });
    res.json({ periodSeconds: 15, tickets: [{ ticketId: '1', seatLabel: 'GA-1', code: 'FG1.1.1.AAAAAAAAAAAAAAAA', received: true }] });
  });
  app.post('/tickets/:ticketId/transfer', (req, res) => {
    calls.push({ path: req.path, headers: req.headers, body: req.body });
    if (req.params.ticketId === 'missing') return res.status(404).json({ error: 'ticket_not_found' });
    res.json({ ticketId: req.params.ticketId, ownerId: req.body.toUserId, transfers: 1, transfersLeft: 1 });
  });
  return { calls, ...listen(app) };
}

/** Records every code instead of emailing it; `fail` makes the next send throw. */
export function fakeMailer() {
  const sent = [];
  return { sent, fail: false, async sendCode(email, code, ttl) { if (this.fail) throw new Error('smtp down'); sent.push({ email, code, ttl }); } };
}
