import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { signTestToken } from '@flashgate/common';
import { buildApp as buildGateway } from '../../gateway/src/app.js';
import { usedKey } from '../../gateway/src/guard.js';
import { tryConnect, seedEvent, cleanup, startStack, listen, reserve, pay, DATABASE_URL, REDIS_URL } from './helpers.js';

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
const getStatus = async (base, holdId) => {
  const res = await fetch(`${base}/bookings/${holdId}`);
  return { status: res.status, body: await res.json() };
};

test('GET /bookings/{holdId} follows the hold: HELD -> PAYMENT_PENDING; unknown is 404', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const { body: { holdId, expiresAt } } = await reserve(stack.booking.base, { eventId: ev.eventId, userId: ev.user('alice'), quantity: 1 }, 'k-status');
    assert.deepEqual(await getStatus(stack.booking.base, holdId), { status: 200, body: { holdId, status: 'HELD', expiresAt } });
    await pay(stack.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'k-pay');
    assert.deepEqual((await getStatus(stack.booking.base, holdId)).body, { holdId, status: 'PAYMENT_PENDING', expiresAt });

    for (const id of [randomUUID(), 'nope']) {
      const missing = await getStatus(stack.booking.base, id);
      assert.deepEqual([missing.status, missing.body.error], [404, 'hold_not_found']);
    }
  } finally { await cleanup(deps, ev); }
});

test('exports the contracts/metrics.md DB metrics; sold out is not counted as a DB error', async (t) => {
  if (skipIfDown(t)) return;
  // Fresh stack so counters start at zero.
  const local = startStack(deps);
  const ev = await seedEvent(deps.pool, { tickets: 1 });
  try {
    const { body: { holdId } } = await reserve(local.booking.base, { eventId: ev.eventId, userId: ev.user('alice'), quantity: 1 }, 'm-1');
    await reserve(local.booking.base, { eventId: ev.eventId, userId: ev.user('alice'), quantity: 1 }, 'm-1');
    await reserve(local.booking.base, { eventId: ev.eventId, userId: ev.user('bob'), quantity: 1 }, 'm-2');
    await pay(local.booking.base, holdId, { paymentMethod: 'tok_visa' }, 'm-pay');

    const metrics = await (await fetch(`${local.booking.base}/metrics`)).text();
    assert.match(metrics, /db_query_duration_seconds_count\{[^}]*operation="reserve_txn"[^}]*\} 1/);
    assert.match(metrics, /db_query_duration_seconds_count\{[^}]*operation="pay_txn"[^}]*\} 1/);
    assert.match(metrics, /db_inflight_queries\{[^}]*\} 0/);
    assert.doesNotMatch(metrics, /db_query_errors_total\{/);
    for (const [action, outcome] of [['reserve', 'created'], ['reserve', 'replayed'], ['reserve', 'sold_out'], ['pay', 'created']]) {
      assert.match(metrics, new RegExp(`booking_requests_total\\{[^}]*action="${action}",outcome="${outcome}"[^}]*\\} 1`), `${action}/${outcome}`);
    }
    assert.match(metrics, /service="booking"/);
  } finally {
    await local.close();
    await cleanup(deps, ev);
  }
});

test('end to end through the real gateway: token -> gateway -> booking -> inventory, retry-safe', async (t) => {
  if (skipIfDown(t)) return;
  const secret = 'booking-e2e-secret';
  const gateway = listen(buildGateway({ redis: deps.redis, secret, bookingUrl: stack.booking.base }).app);
  const ev = await seedEvent(deps.pool);
  const jti = randomUUID();
  try {
    const userId = ev.user('alice');
    const token = signTestToken({ userId, eventId: ev.eventId, secret, jti });
    const viaGateway = (key) => fetch(`${gateway.base}/bookings/reserve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Idempotency-Key': key },
      body: JSON.stringify({ eventId: ev.eventId, userId, quantity: 2 }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

    const first = await viaGateway('e2e-1');
    assert.equal(first.status, 201);
    assert.equal(first.body.ticketIds.length, 2);
    assert.deepEqual(await viaGateway('e2e-1'), first, 'same-key retry replays the same hold');
    const second = await viaGateway('e2e-2');
    assert.deepEqual([second.status, second.body.error], [409, 'token_already_used']);

    const paid = await fetch(`${gateway.base}/bookings/${first.body.holdId}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'e2e-pay' },
      body: JSON.stringify({ paymentMethod: 'tok_visa' }),
    });
    assert.equal(paid.status, 202);
    assert.equal((await getStatus(gateway.base, first.body.holdId)).body.status, 'PAYMENT_PENDING');
  } finally {
    await deps.redis.del(usedKey(jti));
    await gateway.close();
    await cleanup(deps, ev);
  }
});
