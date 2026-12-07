import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { paymentRequestedEventId } from '../src/bookings.js';
import { tryConnect, seedEvent, cleanup, outboxFor, startStack, reserve, pay, call, DATABASE_URL, REDIS_URL } from './helpers.js';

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
const holdStatus = async (holdId) => (await deps.pool.query('SELECT status FROM holds WHERE id = $1', [holdId])).rows[0]?.status;
const paymentEvents = async (holdId) => (await outboxFor(deps.pool, holdId)).filter((r) => r.topic === 'payment-requested');

async function newHold(ev, name = 'alice', quantity = 2) {
  const userId = ev.user(name);
  const res = await reserve(stack.booking.base, { eventId: ev.eventId, userId, quantity }, `reserve-${name}`);
  assert.equal(res.status, 201);
  return { userId, holdId: res.body.holdId };
}

test('pay moves HELD -> PAYMENT_PENDING and writes one payment-requested row with the contract payload', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool, { priceCents: 6000 });
  try {
    const { userId, holdId } = await newHold(ev, 'alice', 2);
    const res = await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'pay-1');
    assert.deepEqual([res.status, res.body], [202, { holdId, status: 'PAYMENT_PENDING' }]);
    assert.equal(await holdStatus(holdId), 'PAYMENT_PENDING');

    const rows = await paymentEvents(holdId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].event_id, paymentRequestedEventId(holdId, 'pay-1'));
    assert.deepEqual(rows[0].payload, {
      holdId, eventId: ev.eventId, userId, amountCents: 2 * 6000, paymentMethod: 'tok_visa', idempotencyKey: 'pay-1',
    });
  } finally { await cleanup(deps, ev); }
});

test('paymentMethod and Idempotency-Key are required (400), without touching the hold', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const { holdId } = await newHold(ev);
    const noMethod = await pay(stack.booking.base, holdId, {}, 'pay-x');
    assert.deepEqual([noMethod.status, noMethod.body.error], [400, 'bad_request']);
    const noKey = await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' });
    assert.deepEqual([noKey.status, noKey.body.error], [400, 'bad_request']);
    assert.equal(await holdStatus(holdId), 'HELD');
    assert.equal((await paymentEvents(holdId)).length, 0);
  } finally { await cleanup(deps, ev); }
});

test('a retry with the same key returns 202 without a second event; another key gets 409', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const { holdId } = await newHold(ev);
    assert.equal((await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'pay-retry')).status, 202);
    const retry = await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'pay-retry');
    assert.deepEqual([retry.status, retry.body.status], [202, 'PAYMENT_PENDING']);
    const other = await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'pay-other');
    assert.deepEqual([other.status, other.body.error], [409, 'hold_not_payable']);
    assert.equal((await paymentEvents(holdId)).length, 1);

    // Still a replay after the saga has confirmed the hold.
    assert.equal((await call(stack.inventory.base, 'POST', `/inventory/holds/${holdId}/confirm`, { body: {} })).status, 200);
    assert.equal((await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'pay-retry')).status, 202);
    assert.equal((await paymentEvents(holdId)).length, 1);
  } finally { await cleanup(deps, ev); }
});

test('10 concurrent payments with different keys: exactly one starts, one event', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const { holdId } = await newHold(ev);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, `pay-race-${i}`)));
    assert.deepEqual(results.map((r) => r.status).sort(), [202, ...Array(9).fill(409)]);
    assert.equal((await paymentEvents(holdId)).length, 1);
  } finally { await cleanup(deps, ev); }
});

test('expired, released and unknown holds cannot be paid', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const expired = await newHold(ev, 'alice');
    await deps.pool.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`, [expired.holdId]);
    const late = await pay(stack.booking.base, expired.holdId, { paymentMethod: 'tok_visa' }, 'pay-late');
    assert.deepEqual([late.status, late.body.error], [409, 'hold_expired']);
    assert.equal(await holdStatus(expired.holdId), 'HELD');

    const released = await newHold(ev, 'bob');
    await call(stack.inventory.base, 'POST', `/inventory/holds/${released.holdId}/release`, { body: {} });
    const gone = await pay(stack.booking.base, released.holdId, { paymentMethod: 'tok_visa' }, 'pay-gone');
    assert.deepEqual([gone.status, gone.body.error], [409, 'hold_not_payable']);

    for (const holdId of [randomUUID(), 'not-a-uuid']) {
      const missing = await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'pay-404');
      assert.deepEqual([missing.status, missing.body.error], [404, 'hold_not_found'], holdId);
    }
  } finally { await cleanup(deps, ev); }
});

test('with X-User-Id (signed in), only the owner can pay for or look at a hold; others get 404', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const { userId, holdId } = await newHold(ev, 'alice');
    const mallory = ev.user('mallory');

    const peek = await call(stack.booking.base, 'GET', `/bookings/${holdId}`, { userId: mallory });
    assert.deepEqual([peek.status, peek.body.error], [404, 'hold_not_found'], 'same answer as a hold that does not exist');
    const steal = await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'pay-mallory', mallory);
    assert.deepEqual([steal.status, steal.body.error], [404, 'hold_not_found']);
    assert.equal(await holdStatus(holdId), 'HELD', 'nothing changed');
    assert.equal((await paymentEvents(holdId)).length, 0);

    const own = await call(stack.booking.base, 'GET', `/bookings/${holdId}`, { userId });
    assert.deepEqual([own.status, own.body.holdId, own.body.status], [200, holdId, 'HELD']);
    assert.equal((await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'pay-owner', userId)).status, 202);
    const retry = await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'pay-owner', mallory);
    assert.equal(retry.status, 404, "a replay is not a way around the check: mallory cannot see alice's payment either");
  } finally { await cleanup(deps, ev); }
});
