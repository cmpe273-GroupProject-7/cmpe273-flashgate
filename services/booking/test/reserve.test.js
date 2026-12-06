import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { holdIdFor, bookingCreatedEventId, reserveIdemKey } from '../src/bookings.js';
import { tryConnect, seedEvent, cleanup, outboxFor, startStack, reserve, call, DATABASE_URL, REDIS_URL } from './helpers.js';

let deps;
let stack;
before(async () => {
  deps = await tryConnect();
  if (deps) stack = startStack(deps);
});
after(async () => {
  await stack?.close();
  await deps?.pool.end();
  await deps?.redis.quit();
});

const skipIfDown = (t) => { if (!deps) { t.skip(`Postgres (${DATABASE_URL}) or Redis (${REDIS_URL}) not reachable`); return true; } };
const heldCount = async (eventId) =>
  (await deps.pool.query(`SELECT count(*)::int AS n FROM tickets WHERE event_id = $1 AND status = 'HELD'`, [eventId])).rows[0].n;

test('reserve holds the seats and writes one booking-created outbox row with the contract payload', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool, { tickets: 10, priceCents: 7500 });
  try {
    const userId = ev.user('alice');
    const res = await reserve(stack.booking.base, { eventId: ev.eventId, userId, quantity: 3 }, 'key-1');
    assert.equal(res.status, 201);
    assert.deepEqual(Object.keys(res.body).sort(), ['expiresAt', 'holdId', 'ticketIds']);
    assert.equal(res.body.holdId, holdIdFor(userId, 'key-1'));
    assert.equal(res.body.ticketIds.length, 3);
    assert.equal(await heldCount(ev.eventId), 3);

    const rows = await outboxFor(deps.pool, res.body.holdId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].topic, 'booking-created');
    assert.equal(rows[0].event_id, bookingCreatedEventId(res.body.holdId));
    assert.deepEqual(rows[0].payload, {
      holdId: res.body.holdId,
      eventId: ev.eventId,
      userId,
      ticketIds: res.body.ticketIds,
      amountCents: 3 * 7500,
      expiresAt: res.body.expiresAt,
    });
    assert.ok(await deps.redis.get(reserveIdemKey(userId, 'key-1')), 'response cached under idem:reserve:<user>:<key>');
  } finally { await cleanup(deps, ev); }
});

test('the queue token from the gateway rides along in booking-created; a malformed one is left out (#117)', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool, { tickets: 10 });
  try {
    const reserveWith = (user, key, queueToken) => call(stack.booking.base, 'POST', '/bookings/reserve', {
      body: { eventId: ev.eventId, userId: ev.user(user), quantity: 1 }, key, headers: { 'X-Admission-Queue-Token': queueToken },
    });
    const ok = await reserveWith('alice', 'key-qt-1', 'ZXZ0.abc_DEF-123');
    assert.equal(ok.status, 201);
    assert.equal((await outboxFor(deps.pool, ok.body.holdId))[0].payload.queueToken, 'ZXZ0.abc_DEF-123');

    const bad = await reserveWith('bob', 'key-qt-2', 'not a token!');
    assert.equal(bad.status, 201, 'a bad token never fails the reservation');
    assert.equal('queueToken' in (await outboxFor(deps.pool, bad.body.holdId))[0].payload, false);
  } finally { await cleanup(deps, ev); }
});

test('a retry with the same key replays the reservation: same hold, no extra seats, no second event', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const body = { eventId: ev.eventId, userId: ev.user('alice'), quantity: 2 };
    const first = await reserve(stack.booking.base, body, 'key-retry');
    const cachedReplay = await reserve(stack.booking.base, body, 'key-retry');
    assert.deepEqual(cachedReplay, first);

    // Redis lost the cached response: the derived holdId still lands on the same hold.
    await deps.redis.del(reserveIdemKey(body.userId, 'key-retry'));
    const dbReplay = await reserve(stack.booking.base, body, 'key-retry');
    assert.deepEqual(dbReplay, first);

    assert.equal(await heldCount(ev.eventId), 2);
    assert.equal((await outboxFor(deps.pool, first.body.holdId)).length, 1);
  } finally { await cleanup(deps, ev); }
});

test('crash between the hold and the outbox row: the retry writes the missing booking-created event', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const userId = ev.user('alice');
    const holdId = holdIdFor(userId, 'key-crash');
    // The first attempt got as far as inventory and died before booking's transaction.
    const held = await call(stack.inventory.base, 'POST', '/inventory/holds', { body: { eventId: ev.eventId, userId, quantity: 2, holdId } });
    assert.equal(held.status, 201);
    assert.equal((await outboxFor(deps.pool, holdId)).length, 0);

    const retry = await reserve(stack.booking.base, { eventId: ev.eventId, userId, quantity: 2 }, 'key-crash');
    assert.equal(retry.status, 201);
    assert.deepEqual(retry.body.ticketIds, held.body.ticketIds);
    assert.equal((await outboxFor(deps.pool, holdId)).length, 1);
    assert.equal(await heldCount(ev.eventId), 2);
  } finally { await cleanup(deps, ev); }
});

test('20 concurrent reserves with the same key: one hold, one event, every caller gets the same answer', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const body = { eventId: ev.eventId, userId: ev.user('alice'), quantity: 2 };
    const results = await Promise.all(Array.from({ length: 20 }, () => reserve(stack.booking.base, body, 'key-race')));
    assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.status)));
    assert.equal(new Set(results.map((r) => r.body.holdId)).size, 1);
    assert.equal(await heldCount(ev.eventId), 2);
    assert.equal((await outboxFor(deps.pool, results[0].body.holdId)).length, 1);
  } finally { await cleanup(deps, ev); }
});

test('same key for a different reservation is a conflict, cached or not', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const userId = ev.user('alice');
    assert.equal((await reserve(stack.booking.base, { eventId: ev.eventId, userId, quantity: 1 }, 'key-reuse')).status, 201);
    const cached = await reserve(stack.booking.base, { eventId: ev.eventId, userId, quantity: 2 }, 'key-reuse');
    assert.deepEqual([cached.status, cached.body.error], [409, 'idempotency_key_conflict']);

    const other = await seedEvent(deps.pool);
    try {
      await deps.redis.del(reserveIdemKey(userId, 'key-reuse'));
      const uncached = await reserve(stack.booking.base, { eventId: other.eventId, userId, quantity: 1 }, 'key-reuse');
      assert.deepEqual([uncached.status, uncached.body.error], [409, 'idempotency_key_conflict']);
    } finally { await cleanup(deps, other); }

    // Two users may pick the same key: they get different holds.
    const bob = await reserve(stack.booking.base, { eventId: ev.eventId, userId: ev.user('bob'), quantity: 1 }, 'key-reuse');
    assert.equal(bob.status, 201);
    assert.notEqual(bob.body.holdId, holdIdFor(userId, 'key-reuse'));
  } finally { await cleanup(deps, ev); }
});

test('sold out is a 409 with nothing written or cached', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool, { tickets: 1 });
  try {
    const userId = ev.user('bob');
    await reserve(stack.booking.base, { eventId: ev.eventId, userId: ev.user('alice'), quantity: 1 }, 'key-a');
    const res = await reserve(stack.booking.base, { eventId: ev.eventId, userId, quantity: 1 }, 'key-b');
    assert.deepEqual([res.status, res.body.error], [409, 'sold_out']);
    assert.equal((await outboxFor(deps.pool, holdIdFor(userId, 'key-b'))).length, 0);
    assert.equal(await deps.redis.get(reserveIdemKey(userId, 'key-b')), null);
  } finally { await cleanup(deps, ev); }
});

test('bad input is 400, an unknown event 404, and inventory being down 503 with nothing written', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  const down = startStack(deps, { inventoryUrl: 'http://127.0.0.1:1' });
  try {
    const userId = ev.user('alice');
    for (const [body, key, label] of [
      [{ eventId: ev.eventId, userId, quantity: 1 }, undefined, 'missing key'],
      [{ eventId: ev.eventId, userId, quantity: 5 }, 'k', 'quantity 5'],
      [{ eventId: ev.eventId, userId }, 'k', 'no quantity'],
      [{ eventId: 'bad id!', userId, quantity: 1 }, 'k', 'bad eventId'],
    ]) {
      const res = await reserve(stack.booking.base, body, key);
      assert.deepEqual([res.status, res.body.error], [400, 'bad_request'], label);
    }
    const unknown = await reserve(stack.booking.base, { eventId: 'evt-does-not-exist', userId, quantity: 1 }, 'k-404');
    assert.deepEqual([unknown.status, unknown.body.error], [404, 'event_not_found']);

    const unavailable = await reserve(down.booking.base, { eventId: ev.eventId, userId, quantity: 1 }, 'k-down');
    assert.deepEqual([unavailable.status, unavailable.body.error], [503, 'inventory_unavailable']);
    assert.equal(await heldCount(ev.eventId), 0);
    assert.equal(await deps.redis.get(reserveIdemKey(userId, 'k-down')), null);
  } finally {
    await down.close();
    await cleanup(deps, ev);
  }
});
