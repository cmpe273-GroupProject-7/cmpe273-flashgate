import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import { createPool, withTransaction } from '@flashgate/common';
import { handleEvent, httpClient, survivePostgresDrops } from '../src/saga.js';

export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL
  ?? 'postgres://flashgate:flashgate@localhost:5432/flashgate';

const SCHEMA_SQL = readFileSync(new URL('../../../contracts/db/schema.sql', import.meta.url), 'utf8');
const SCHEMA_LOCK = 273001; // same lock as the other services' tests

/** Pool whose saga_state and outbox are private copies in a throwaway schema. Null if Postgres isn't reachable. */
export async function tryIsolatedPool() {
  const schema = `test_saga_${randomBytes(4).toString('hex')}`;
  const admin = createPool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 1000, max: 1 });
  let client;
  try {
    client = await admin.connect();
  } catch {
    await admin.end();
    return null;
  }
  try {
    await client.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK]);
    await client.query(SCHEMA_SQL);
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`CREATE TABLE ${schema}.saga_state (LIKE public.saga_state INCLUDING ALL)`);
    await client.query(`CREATE TABLE ${schema}.outbox (LIKE public.outbox INCLUDING ALL)`);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK]).catch(() => {});
    client.release();
  }
  const pool = survivePostgresDrops(createPool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}`, application_name: schema }));
  pool.dispose = async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  };
  return pool;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Deliver an event to the saga as the consumer would (inside a transaction). */
export const deliver = (pool, type, payload) =>
  withTransaction(pool, (tx) => handleEvent(tx, { eventId: randomUUID(), type, version: 1, occurredAt: new Date().toISOString(), aggregateId: payload.holdId, payload }));

/** booking-created + payment-requested for a new hold; returns the hold's details. */
export async function startBooking(pool, { paymentMethod = 'tok_visa', idempotencyKey = 'client-key-1', queueToken } = {}) {
  const holdId = randomUUID();
  const hold = { holdId, eventId: 'evt-demo-1', userId: 'maya', ticketIds: ['101', '102'], amountCents: 10000 };
  await deliver(pool, 'booking-created', {
    ...hold, expiresAt: new Date(Date.now() + 300000).toISOString(), ...(queueToken ? { queueToken } : {}),
  });
  await deliver(pool, 'payment-requested', { holdId, eventId: hold.eventId, userId: hold.userId, amountCents: hold.amountCents, paymentMethod, idempotencyKey });
  return hold;
}

export async function state(pool, holdId) {
  const { rows: [row] } = await pool.query('SELECT * FROM saga_state WHERE hold_id = $1', [holdId]);
  return row;
}

export async function outboxRows(pool) {
  const { rows } = await pool.query('SELECT event_id, topic, key, payload, created_at FROM outbox ORDER BY id');
  return rows;
}

/** Make a row due now (skip its wait), e.g. to simulate time passing. */
export const makeDue = (pool, holdId) => pool.query('UPDATE saga_state SET next_attempt_at = now() WHERE hold_id = $1', [holdId]);

async function listen(app) {
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  return { server, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

/**
 * Fake payment service with the S3 API. Behaviour is programmable per test:
 *   fake.down = true                 -> every request gets HTTP 503
 *   fake.outcome = 'SUCCEEDED' ...   -> what cancel finds (null = still PROCESSING, so cancel wins)
 *   fake.forget = true               -> charges are dropped (cancel then answers 404)
 *   fake.deadlineMs                  -> deadline payment stores when the saga doesn't pass one (unused: saga passes it)
 */
export async function fakePayment() {
  const fake = { down: false, outcome: null, forget: false, payments: new Map(), calls: [] };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    fake.calls.push(`${req.method} ${req.path}`);
    if (fake.down) return res.status(503).json({ error: 'unavailable' });
    next();
  });
  const view = (p) => ({ ...p });
  app.post('/payments', (req, res) => {
    const b = req.body;
    const existing = [...fake.payments.values()].find((p) => p.idempotencyKey === b.idempotencyKey);
    if (existing) return res.status(200).json(view(existing));
    if (fake.payments.has(b.holdId)) return res.status(409).json({ error: 'payment_exists_for_hold' });
    const p = { paymentId: `pay_${b.holdId.slice(0, 8)}`, holdId: b.holdId, userId: b.userId, amountCents: b.amountCents,
      status: 'PROCESSING', failureReason: null, deadline: b.deadline, idempotencyKey: b.idempotencyKey, paymentMethod: b.paymentMethod };
    if (!fake.forget) fake.payments.set(b.holdId, p);
    res.status(202).json(view(p));
  });
  app.get('/payments/:holdId', (req, res) => {
    const p = fake.payments.get(req.params.holdId);
    return p ? res.json(view(p)) : res.status(404).json({ error: 'payment_not_found' });
  });
  app.post('/payments/:holdId/cancel', (req, res) => {
    const p = fake.payments.get(req.params.holdId);
    if (!p) return res.status(404).json({ error: 'payment_not_found' });
    if (p.status === 'PROCESSING') {
      if (fake.outcome) Object.assign(p, fake.outcome);
      else Object.assign(p, { status: 'CANCELLED', failureReason: 'cancelled' });
    }
    res.json(view(p));
  });
  const srv = await listen(app);
  return Object.assign(fake, srv, { client: httpClient(srv.url, { timeoutMs: 2000 }) });
}

/**
 * Fake inventory with the J1 confirm/release API (idempotent). fake.down -> 503; fake.holds tracks status.
 * Holds are created on first use as PAYMENT_PENDING.
 */
export async function fakeInventory() {
  const fake = { down: false, holds: new Map(), calls: [] };
  const hold = (id) => {
    if (!fake.holds.has(id)) fake.holds.set(id, { holdId: id, eventId: 'evt-demo-1', userId: 'maya', status: 'PAYMENT_PENDING', ticketIds: ['101', '102'] });
    return fake.holds.get(id);
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    fake.calls.push(`${req.method} ${req.path} ${JSON.stringify(req.body ?? {})}`);
    if (fake.down) return res.status(503).json({ error: 'unavailable' });
    next();
  });
  app.post('/inventory/holds/:id/confirm', (req, res) => {
    const h = hold(req.params.id);
    if (h.status === 'RELEASED' || h.status === 'EXPIRED') return res.status(409).json({ error: 'hold_not_active' });
    h.status = 'CONFIRMED';
    h.paymentId ??= req.body.paymentId;
    res.json({ ...h });
  });
  app.post('/inventory/holds/:id/release', (req, res) => {
    const h = hold(req.params.id);
    if (h.status === 'CONFIRMED') return res.status(409).json({ error: 'hold_confirmed' });
    const first = h.status !== 'RELEASED';
    h.status = 'RELEASED';
    h.reason ??= req.body.reason;
    res.json({ holdId: h.holdId, eventId: h.eventId, status: 'RELEASED', reason: req.body.reason, ticketIds: first ? h.ticketIds : [] });
  });
  const srv = await listen(app);
  return Object.assign(fake, srv, { client: httpClient(srv.url, { timeoutMs: 2000 }) });
}

/**
 * Fake admission with POST /admission/release (same validation and answers as services/admission):
 *   fake.down = true  -> HTTP 503
 *   fake.leases       -> Set of "eventId|queueToken" holding a slot; release answers released: true once
 */
export async function fakeAdmission() {
  const fake = { down: false, leases: new Set(), calls: [] };
  const app = express();
  app.use(express.json());
  app.post('/admission/release', (req, res) => {
    fake.calls.push(req.body);
    if (fake.down) return res.status(503).json({ error: 'unavailable' });
    const { eventId, queueToken } = req.body ?? {};
    if (typeof eventId !== 'string' || typeof queueToken !== 'string' || queueToken.length === 0 || queueToken.length > 256) {
      return res.status(400).json({ error: 'bad_request', message: 'eventId and queueToken are required' });
    }
    const released = fake.leases.delete(`${eventId}|${queueToken}`);
    res.json({ released, inflight: fake.leases.size });
  });
  const srv = await listen(app);
  return Object.assign(fake, srv, { client: httpClient(srv.url, { timeoutMs: 2000 }) });
}
