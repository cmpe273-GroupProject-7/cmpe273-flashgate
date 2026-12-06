import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { signTestToken } from '@flashgate/common';
import { buildApp } from '../src/app.js';
import { usedKey } from '../src/guard.js';
import { tryConnect, listen, stubBooking, REDIS_URL } from './helpers.js';

const SECRET = 'gateway-test-secret';
const eventId = 'evt-demo-1';

let redis;
let booking;
let gateway;
const jtis = [];
before(async () => {
  redis = await tryConnect();
  if (!redis) return;
  booking = stubBooking();
  gateway = listen(buildApp({ redis, secret: SECRET, bookingUrl: booking.base }).app);
});
after(async () => {
  if (jtis.length) await redis?.del(...jtis.map(usedKey));
  await gateway?.close();
  await booking?.close();
  await redis?.quit();
});

const skipIfNoRedis = (t) => { if (!redis) { t.skip(`Redis not reachable at ${REDIS_URL}`); return true; } };

/** A fresh admission token (its jti is cleaned up after the run). */
function mint({ userId = 'alice', ...opts } = {}) {
  const jti = randomUUID();
  jtis.push(jti);
  return signTestToken({ userId, eventId, seq: 42, secret: SECRET, jti, ...opts });
}

function reserve(base, { token, key = randomUUID(), body = { eventId, userId: 'alice', quantity: 2 } } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['Idempotency-Key'] = key;
  return fetch(`${base}/bookings/reserve`, { method: 'POST', headers, body: JSON.stringify(body) })
    .then(async (res) => ({ status: res.status, body: await res.json() }));
}

test('valid token: reserve is forwarded to booking with the idempotency key and admission seq', async (t) => {
  if (skipIfNoRedis(t)) return;
  const before = booking.calls.length;
  const res = await reserve(gateway.base, { token: mint(), key: 'key-valid-1' });
  assert.equal(res.status, 201);
  assert.ok(res.body.holdId);

  const call = booking.calls.at(-1);
  assert.equal(booking.calls.length, before + 1);
  assert.deepEqual(call.body, { eventId, userId: 'alice', quantity: 2 });
  assert.equal(call.headers['idempotency-key'], 'key-valid-1');
  assert.equal(call.headers['x-admission-seq'], '42');
  assert.match(call.headers['x-admission-jti'], /^[0-9a-f-]{36}$/);
  assert.equal(call.headers.authorization, undefined, 'the admission token stops at the gateway');
});

test('the queue token (qt claim) is forwarded so booking-created can carry it (#117)', async (t) => {
  if (skipIfNoRedis(t)) return;
  const res = await reserve(gateway.base, { token: mint({ queueToken: 'ZXZ0.abc_DEF-123' }) });
  assert.equal(res.status, 201);
  assert.equal(booking.calls.at(-1).headers['x-admission-queue-token'], 'ZXZ0.abc_DEF-123');
});

test('401 for missing, malformed, forged and expired tokens; booking is never called', async (t) => {
  if (skipIfNoRedis(t)) return;
  const before = booking.calls.length;
  const expired = mint({ ttlSeconds: 60, now: Date.now() - 120_000 });
  const forged = mint({ secret: 'not-the-secret' });
  const cases = [
    [undefined, 'invalid_token'],
    ['not-a-jwt', 'invalid_token'],
    [forged, 'invalid_token'],
    [expired, 'token_expired'],
  ];
  for (const [token, code] of cases) {
    const res = await reserve(gateway.base, { token });
    assert.deepEqual([res.status, res.body.error], [401, code], String(token).slice(0, 20));
  }
  assert.equal(booking.calls.length, before);
});

test('403 when the token belongs to another user or event, without burning the token', async (t) => {
  if (skipIfNoRedis(t)) return;
  const token = mint({ userId: 'alice' });
  const otherUser = await reserve(gateway.base, { token, body: { eventId, userId: 'mallory', quantity: 1 } });
  assert.deepEqual([otherUser.status, otherUser.body.error], [403, 'wrong_user_or_event']);
  const otherEvent = await reserve(gateway.base, { token, body: { eventId: 'evt-other', userId: 'alice', quantity: 1 } });
  assert.deepEqual([otherEvent.status, otherEvent.body.error], [403, 'wrong_user_or_event']);

  assert.equal((await reserve(gateway.base, { token })).status, 201, 'the rightful owner can still use it');
});

test('400 for a bad body or missing Idempotency-Key, without burning the token', async (t) => {
  if (skipIfNoRedis(t)) return;
  const token = mint();
  for (const [opts, label] of [
    [{ key: null }, 'missing key'],
    [{ key: 'has space' }, 'bad key'],
    [{ body: { eventId, userId: 'alice', quantity: 5 } }, 'quantity 5'],
    [{ body: { eventId, userId: 'alice' } }, 'no quantity'],
    [{ body: { userId: 'alice', quantity: 1 } }, 'no eventId'],
  ]) {
    const res = await reserve(gateway.base, { token, ...opts });
    assert.deepEqual([res.status, res.body.error], [400, 'bad_request'], label);
  }
  assert.equal((await reserve(gateway.base, { token })).status, 201);
});

test('single use: another reservation gets 409, a retry with the same Idempotency-Key replays', async (t) => {
  if (skipIfNoRedis(t)) return;
  const token = mint();
  const first = await reserve(gateway.base, { token, key: 'key-retry-1' });
  assert.equal(first.status, 201);

  const reused = await reserve(gateway.base, { token, key: 'key-retry-2' });
  assert.deepEqual([reused.status, reused.body.error], [409, 'token_already_used']);

  const retry = await reserve(gateway.base, { token, key: 'key-retry-1' });
  assert.equal(retry.status, 201);
  assert.equal(retry.body.holdId, first.body.holdId, 'booking replayed the original hold');
});

test('the used-token marker expires with the token, not before', async (t) => {
  if (skipIfNoRedis(t)) return;
  const jti = randomUUID();
  jtis.push(jti);
  const token = signTestToken({ userId: 'alice', eventId, secret: SECRET, jti, ttlSeconds: 120 });
  assert.equal((await reserve(gateway.base, { token, key: 'key-ttl' })).status, 201);
  assert.equal(await redis.get(usedKey(jti)), 'key-ttl');
  const ttl = await redis.ttl(usedKey(jti));
  assert.ok(ttl > 110 && ttl <= 120, `ttl ${ttl}`);
});

test('50 concurrent reserves with one token and different keys: exactly one reaches booking', async (t) => {
  if (skipIfNoRedis(t)) return;
  const token = mint();
  const before = booking.calls.length;
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) => reserve(gateway.base, { token, key: `race-${i}` })));
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, ...Array(49).fill(409)]);
  assert.equal(booking.calls.length, before + 1);
});

test('pay and status are passed through to booking with their status codes', async (t) => {
  if (skipIfNoRedis(t)) return;
  const holdId = randomUUID();
  const pay = await fetch(`${gateway.base}/bookings/${holdId}/pay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'pay-key-1' },
    body: JSON.stringify({ paymentMethod: 'tok_visa' }),
  });
  assert.equal(pay.status, 202);
  assert.deepEqual(await pay.json(), { holdId, status: 'PAYMENT_PENDING' });
  const call = booking.calls.at(-1);
  assert.equal(call.headers['idempotency-key'], 'pay-key-1');
  assert.deepEqual(call.body, { paymentMethod: 'tok_visa' });

  const missing = await fetch(`${gateway.base}/bookings/missing/pay`, { method: 'POST' });
  assert.equal(missing.status, 404);

  const status = await fetch(`${gateway.base}/bookings/${holdId}`);
  assert.deepEqual([status.status, (await status.json()).status], [200, 'HELD']);
});

test('booking down -> 502 booking_unavailable; booking too slow -> 504 booking_timeout', async (t) => {
  if (skipIfNoRedis(t)) return;
  const closed = listen(buildApp({ redis, secret: SECRET, bookingUrl: 'http://127.0.0.1:1' }).app);
  const slowBooking = stubBooking({ delayMs: 500 });
  const slow = listen(buildApp({ redis, secret: SECRET, bookingUrl: slowBooking.base, bookingTimeoutMs: 100 }).app);
  try {
    const down = await reserve(closed.base, { token: mint() });
    assert.deepEqual([down.status, down.body.error], [502, 'booking_unavailable']);
    const timedOut = await reserve(slow.base, { token: mint() });
    assert.deepEqual([timedOut.status, timedOut.body.error], [504, 'booking_timeout']);
  } finally {
    await closed.close();
    await slow.close();
    await slowBooking.close();
  }
});

test('metrics count each token check outcome', async (t) => {
  if (skipIfNoRedis(t)) return;
  const local = listen(buildApp({ redis, secret: SECRET, bookingUrl: booking.base }).app);
  try {
    const token = mint();
    await reserve(local.base, { token, key: 'm-1' });
    await reserve(local.base, { token, key: 'm-1' });
    await reserve(local.base, { token, key: 'm-2' });
    await reserve(local.base, { token: 'garbage' });
    const metrics = await (await fetch(`${local.base}/metrics`)).text();
    for (const outcome of ['admitted', 'retry', 'token_already_used', 'invalid_token']) {
      assert.match(metrics, new RegExp(`gateway_admission_checks_total\\{[^}]*outcome="${outcome}"[^}]*\\} 1`), outcome);
    }
    assert.match(metrics, /service="gateway"/);
  } finally {
    await local.close();
  }
});
