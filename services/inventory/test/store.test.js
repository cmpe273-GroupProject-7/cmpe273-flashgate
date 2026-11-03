import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { InventoryStore } from '../src/store.js';
import { tryConnect, seedEvent, cleanup, ticketCounts, DATABASE_URL } from './helpers.js';

let pool;
let store;
before(async () => {
  pool = await tryConnect();
  if (pool) store = new InventoryStore(pool, { holdTtlSeconds: 300 });
});
after(async () => { await pool?.end(); });

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };
const req = (eventId, extra = {}) => ({ eventId, userId: 'alice', quantity: 2, holdId: randomUUID(), ...extra });
const code = async (promise) => { try { await promise; return 'ok'; } catch (err) { return err.code; } };

test('hold marks tickets HELD under the hold and sets expires_at from ttlSeconds', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 10);
  try {
    const before = Date.now();
    const hold = await store.hold(req(eventId, { quantity: 3, ttlSeconds: 120 }));
    assert.equal(hold.status, 'HELD');
    assert.equal(hold.ticketIds.length, 3);
    assert.ok(hold.ticketIds.every((id) => typeof id === 'string'));
    const ttl = (Date.parse(hold.expiresAt) - before) / 1000;
    assert.ok(ttl > 110 && ttl <= 125, `ttl ${ttl}`);

    const { rows } = await pool.query('SELECT id::text, status FROM tickets WHERE hold_id = $1 ORDER BY id', [hold.holdId]);
    assert.deepEqual(rows.map((r) => r.id), hold.ticketIds);
    assert.ok(rows.every((r) => r.status === 'HELD'));
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 7, HELD: 3, SOLD: 0 });
    assert.deepEqual(await store.get(hold.holdId), { ...hold });
  } finally { await cleanup(pool, eventId); }
});

test('hold is all-or-nothing: asking for more than remain holds nothing', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 3);
  try {
    const holdId = randomUUID();
    assert.equal(await code(store.hold(req(eventId, { quantity: 4, holdId }))), 'sold_out');
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 3, HELD: 0, SOLD: 0 });
    assert.equal((await pool.query('SELECT 1 FROM holds WHERE id = $1', [holdId])).rowCount, 0, 'hold row not rolled back');
    assert.equal((await store.hold(req(eventId, { quantity: 3 }))).ticketIds.length, 3);
  } finally { await cleanup(pool, eventId); }
});

test('retrying the same holdId replays the hold instead of taking more tickets', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 10);
  try {
    const body = req(eventId);
    const first = await store.hold(body);
    const again = await store.hold(body);
    assert.equal(again.replayed, true);
    assert.deepEqual(again.ticketIds, first.ticketIds);
    assert.equal(again.expiresAt, first.expiresAt);
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 8, HELD: 2, SOLD: 0 });

    // Same idempotency key or holdId reused for a different hold is a client bug, not a replay.
    assert.equal(await code(store.hold(req(eventId, { idempotencyKey: body.holdId }))), 'idempotency_key_conflict');
    assert.equal(await code(store.hold({ ...body, userId: 'mallory' })), 'idempotency_key_conflict');
  } finally { await cleanup(pool, eventId); }
});

test('confirm sells the tickets and is idempotent; a released hold cannot be confirmed', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 10);
  try {
    const hold = await store.hold(req(eventId));
    const confirmed = await store.confirm(hold.holdId);
    assert.equal(confirmed.status, 'CONFIRMED');
    assert.deepEqual(confirmed.ticketIds, hold.ticketIds);
    assert.deepEqual(await store.confirm(hold.holdId), confirmed);
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 8, HELD: 0, SOLD: 2 });
    assert.equal(await code(store.release(hold.holdId)), 'hold_confirmed');

    const other = await store.hold(req(eventId));
    await store.release(other.holdId);
    assert.equal(await code(store.confirm(other.holdId)), 'hold_not_active');
  } finally { await cleanup(pool, eventId); }
});

test('confirm accepts PAYMENT_PENDING even past expiry, but not an expired HELD hold', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 10);
  try {
    const stale = await store.hold(req(eventId));
    const paying = await store.hold(req(eventId));
    await pool.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = ANY($1::uuid[])`, [[stale.holdId, paying.holdId]]);
    await pool.query(`UPDATE holds SET status = 'PAYMENT_PENDING' WHERE id = $1`, [paying.holdId]);

    assert.equal(await code(store.confirm(stale.holdId)), 'hold_expired');
    assert.equal((await store.get(stale.holdId)).status, 'HELD', 'failed confirm must not change the hold');
    assert.equal((await store.confirm(paying.holdId)).status, 'CONFIRMED');
  } finally { await cleanup(pool, eventId); }
});

test('release returns tickets to the pool once; reason EXPIRED marks the hold EXPIRED', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 4);
  try {
    const hold = await store.hold(req(eventId, { quantity: 4 }));
    const released = await store.release(hold.holdId, { reason: 'PAYMENT_FAILED' });
    assert.deepEqual(released, { holdId: hold.holdId, eventId, status: 'RELEASED', reason: 'PAYMENT_FAILED', ticketIds: hold.ticketIds });
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 4, HELD: 0, SOLD: 0 });
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM tickets WHERE hold_id = $1', [hold.holdId])).rows[0].n, 0);

    const again = await store.release(hold.holdId, { reason: 'PAYMENT_FAILED' });
    assert.deepEqual([again.replayed, again.ticketIds, again.status], [true, [], 'RELEASED']);

    // The same seats can be held again.
    const next = await store.hold(req(eventId, { quantity: 4 }));
    assert.deepEqual(next.ticketIds, hold.ticketIds);
    assert.equal((await store.release(next.holdId, { reason: 'EXPIRED' })).status, 'EXPIRED');
  } finally { await cleanup(pool, eventId); }
});

test('confirm writes one bookings row; a repeat fills in a missing paymentId but never replaces it', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 10);
  try {
    const hold = await store.hold(req(eventId));
    const first = await store.confirm(hold.holdId);
    assert.equal(first.paymentId, null);
    assert.match(first.bookingId, /^[0-9a-f-]{36}$/);

    const withPayment = await store.confirm(hold.holdId, { paymentId: 'pay_123' });
    assert.deepEqual([withPayment.bookingId, withPayment.paymentId], [first.bookingId, 'pay_123']);
    const again = await store.confirm(hold.holdId, { paymentId: 'pay_other' });
    assert.equal(again.paymentId, 'pay_123', 'a recorded payment is never replaced');

    const { rows } = await pool.query('SELECT id, user_id, payment_id, status FROM bookings WHERE hold_id = $1', [hold.holdId]);
    assert.deepEqual(rows, [{ id: first.bookingId, user_id: 'alice', payment_id: 'pay_123', status: 'CONFIRMED' }]);
  } finally { await cleanup(pool, eventId); }
});

test('release accepts the saga reasons PAYMENT_FAILED and PAYMENT_TIMEOUT', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 4);
  try {
    for (const reason of ['PAYMENT_FAILED', 'PAYMENT_TIMEOUT']) {
      const hold = await store.hold(req(eventId));
      const released = await store.release(hold.holdId, { reason });
      assert.deepEqual([released.status, released.reason, released.ticketIds.length], ['RELEASED', reason, 2]);
    }
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 4, HELD: 0, SOLD: 0 });
  } finally { await cleanup(pool, eventId); }
});

test('unknown holds and events are 404s; bad input is rejected before touching the DB', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 2);
  try {
    const missing = randomUUID();
    assert.equal(await code(store.get(missing)), 'hold_not_found');
    assert.equal(await code(store.confirm(missing)), 'hold_not_found');
    assert.equal(await code(store.release(missing)), 'hold_not_found');
    assert.equal(await code(store.hold(req('evt-does-not-exist'))), 'event_not_found');

    for (const bad of [
      { quantity: 0 }, { quantity: 5 }, { quantity: '2' }, { quantity: 1.5 },
      { holdId: 'not-a-uuid' }, { eventId: 'bad id!' }, { userId: '' }, { ttlSeconds: 0 }, { ttlSeconds: 86400 },
    ]) {
      assert.equal(await code(store.hold(req(eventId, bad))), 'bad_request', JSON.stringify(bad));
    }
    assert.equal(await code(store.release(missing, { reason: 'BECAUSE' })), 'bad_request');
    assert.equal(await code(store.confirm('nope')), 'bad_request');
    assert.equal(await code(store.confirm(missing, { paymentId: 42 })), 'bad_request');
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 2, HELD: 0, SOLD: 0 });
  } finally { await cleanup(pool, eventId); }
});
