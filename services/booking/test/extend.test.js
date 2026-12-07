import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tryConnect, seedEvent, cleanup, startStack, reserve, pay, call, DATABASE_URL, REDIS_URL } from './helpers.js';

// #141 "Extend +60s" through booking, against a real inventory service.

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
const extend = (base, holdId, userId) => call(base, 'POST', `/bookings/${holdId}/extend`, { userId });

async function newHold(ev, name = 'alice') {
  const userId = ev.user(name);
  const res = await reserve(stack.booking.base, { eventId: ev.eventId, userId, quantity: 1 }, `reserve-${name}`);
  assert.equal(res.status, 201);
  return { userId, holdId: res.body.holdId, expiresAt: res.body.expiresAt };
}

test('the owner extends a held reservation once by 60 s; status shows the new deadline; payment still works', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const { userId, holdId, expiresAt } = await newHold(ev);
    const res = await extend(stack.booking.base, holdId, userId);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['expiresAt', 'holdId', 'status']);
    assert.deepEqual([res.body.holdId, res.body.status], [holdId, 'HELD']);
    assert.equal(Date.parse(res.body.expiresAt) - Date.parse(expiresAt), 60_000);

    const again = await extend(stack.booking.base, holdId, userId);
    assert.deepEqual([again.status, again.body], [200, res.body], 'a retry gets the same deadline, not another minute');

    const status = await call(stack.booking.base, 'GET', `/bookings/${holdId}`, { userId });
    assert.deepEqual(status.body, { holdId, status: 'HELD', expiresAt: res.body.expiresAt });

    assert.equal((await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'pay-1', userId)).status, 202);
    const late = await extend(stack.booking.base, holdId, userId);
    assert.deepEqual([late.status, late.body.error], [409, 'hold_not_extendable'], 'not once payment started');
  } finally { await cleanup(deps, ev); }
});

test('extend needs X-User-Id and the right owner; unknown holds are 404', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const { holdId, expiresAt } = await newHold(ev);
    const anonymous = await extend(stack.booking.base, holdId);
    assert.deepEqual([anonymous.status, anonymous.body.error], [401, 'sign_in_required']);
    const mallory = await extend(stack.booking.base, holdId, ev.user('mallory'));
    assert.deepEqual([mallory.status, mallory.body.error], [404, 'hold_not_found']);
    for (const id of [randomUUID(), 'nope']) {
      const missing = await extend(stack.booking.base, id, ev.user('alice'));
      assert.deepEqual([missing.status, missing.body.error], [404, 'hold_not_found'], id);
    }
    const { rows: [row] } = await deps.pool.query('SELECT expires_at, extended_at FROM holds WHERE id = $1', [holdId]);
    assert.deepEqual([row.expires_at.toISOString(), row.extended_at], [expiresAt, null], 'nothing changed');
  } finally { await cleanup(deps, ev); }
});

test('an expired hold is not extended (409 hold_expired)', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const { userId, holdId } = await newHold(ev);
    await deps.pool.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`, [holdId]);
    const res = await extend(stack.booking.base, holdId, userId);
    assert.deepEqual([res.status, res.body.error], [409, 'hold_expired']);
  } finally { await cleanup(deps, ev); }
});

test('inventory unreachable -> 503 inventory_unavailable', async (t) => {
  if (skipIfDown(t)) return;
  const dead = startStack(deps, { inventoryUrl: 'http://127.0.0.1:1' });
  try {
    const res = await extend(dead.booking.base, randomUUID(), 'alice');
    assert.deepEqual([res.status, res.body.error], [503, 'inventory_unavailable']);
  } finally { await dead.close(); }
});
