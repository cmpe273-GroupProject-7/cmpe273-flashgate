import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { signTestToken, signTestSession, userIdForEmail } from '@flashgate/common';
import { buildApp } from '../src/app.js';
import { usedKey } from '../src/guard.js';
import { tryConnect, listen, stubBooking, REDIS_URL } from './helpers.js';

const SECRET = 'gateway-test-secret';
const SESSION_SECRET = 'gateway-session-test-secret';
const eventId = 'evt-demo-1';
const alice = { email: 'alice@example.com', id: userIdForEmail('alice@example.com') };
const bob = { email: 'bob@example.com', id: userIdForEmail('bob@example.com') };

let redis;
let booking;
let open;
let required;
const jtis = [];
before(async () => {
  redis = await tryConnect();
  if (!redis) return;
  booking = stubBooking();
  const deps = { redis, secret: SECRET, bookingUrl: booking.base, sessionSecret: SESSION_SECRET };
  open = listen(buildApp(deps).app);
  required = listen(buildApp({ ...deps, authRequired: true }).app);
});
after(async () => {
  if (jtis.length) await redis?.del(...jtis.map(usedKey));
  await open?.close();
  await required?.close();
  await booking?.close();
  await redis?.quit();
});

const skipIfNoRedis = (t) => { if (!redis) { t.skip(`Redis not reachable at ${REDIS_URL}`); return true; } };

function mint(userId) {
  const jti = randomUUID();
  jtis.push(jti);
  return { jti, token: signTestToken({ userId, eventId, seq: 7, secret: SECRET, jti }) };
}
const cookie = (who) => `fg_session=${signTestSession({ email: who.email, secret: SESSION_SECRET })}`;

function reserve(base, { token, session, body, headers = {} }) {
  return fetch(`${base}/bookings/reserve`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), Authorization: `Bearer ${token}`,
      ...(session ? { Cookie: session } : {}), ...headers,
    },
    body: JSON.stringify(body),
  });
}

test('signed in: booking gets the session user, whatever userId the body names', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { token } = mint(alice.id);
  const res = await reserve(open.base, { token, session: cookie(alice), body: { eventId, userId: 'someone-else', quantity: 1 } });
  assert.equal(res.status, 201);
  const call = booking.calls.at(-1);
  assert.equal(call.body.userId, alice.id);
  assert.equal(call.headers['x-user-id'], alice.id);
});

test("someone else's admission token is refused for a signed-in user, and is not burned", async (t) => {
  if (skipIfNoRedis(t)) return;
  const { token, jti } = mint(alice.id);
  const res = await reserve(open.base, { token, session: cookie(bob), body: { eventId, userId: alice.id, quantity: 1 } });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'wrong_user_or_event');
  assert.equal(await redis.exists(usedKey(jti)), 0, 'alice can still use her token');
});

test('AUTH_REQUIRED=false (default): no session still works as before, without X-User-Id', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { token } = mint('k6-user-1');
  const res = await reserve(open.base, { token, body: { eventId, userId: 'k6-user-1', quantity: 1 }, headers: { 'X-User-Id': 'mallory' } });
  assert.equal(res.status, 201);
  const call = booking.calls.at(-1);
  assert.equal(call.body.userId, 'k6-user-1');
  assert.equal(call.headers['x-user-id'], undefined, 'a client-sent X-User-Id never reaches booking');
});

test('AUTH_REQUIRED=true: no session is 401 sign_in_required on every booking call; nothing reaches booking', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { token, jti } = mint(alice.id);
  const before = booking.calls.length;
  const calls = [
    reserve(required.base, { token, body: { eventId, userId: alice.id, quantity: 1 } }),
    reserve(required.base, { token, session: 'fg_session=forged', body: { eventId, userId: alice.id, quantity: 1 } }),
    fetch(`${required.base}/bookings/h-1/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
    fetch(`${required.base}/bookings/h-1`),
  ];
  for (const res of await Promise.all(calls)) {
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, 'sign_in_required');
  }
  assert.equal(booking.calls.length, before);
  assert.equal(await redis.exists(usedKey(jti)), 0, 'the admission token is not burned');
});

test('AUTH_REQUIRED=true with a session: reserve, pay and status carry X-User-Id to booking', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { token } = mint(alice.id);
  const res = await reserve(required.base, { token, session: cookie(alice), body: { eventId, userId: alice.id, quantity: 2 } });
  assert.equal(res.status, 201);
  const { holdId } = await res.json();

  const pay = await fetch(`${required.base}/bookings/${holdId}/pay`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'pay-1', Cookie: cookie(alice) }, body: '{}',
  });
  assert.equal(pay.status, 202);
  assert.equal(booking.calls.at(-1).headers['x-user-id'], alice.id);
  assert.equal(booking.calls.at(-1).headers['idempotency-key'], 'pay-1');

  assert.equal((await fetch(`${required.base}/bookings/${holdId}`, { headers: { Cookie: cookie(alice) } })).status, 200);
  assert.equal(booking.calls.at(-1).headers['x-user-id'], alice.id);
});

test('GET /bookings (profile, #168) needs a session even with AUTH_REQUIRED=false, and lists only the session user', async (t) => {
  if (skipIfNoRedis(t)) return;
  const before = booking.calls.length;
  for (const res of await Promise.all([
    fetch(`${open.base}/bookings`),
    fetch(`${open.base}/bookings?userId=${alice.id}`, { headers: { 'X-User-Id': alice.id } }),
    fetch(`${open.base}/bookings`, { headers: { Cookie: 'fg_session=forged' } }),
  ])) {
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, 'sign_in_required');
  }
  assert.equal(booking.calls.length, before, 'nothing reaches booking without a session');

  const res = await fetch(`${open.base}/bookings?limit=5&userId=${bob.id}`, { headers: { Cookie: cookie(alice), 'X-User-Id': bob.id } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { bookings: [] });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const call = booking.calls.at(-1);
  assert.equal(call.path, '/bookings');
  assert.equal(call.headers['x-user-id'], alice.id);
  assert.deepEqual({ ...call.query }, { limit: '5' }, 'only limit is passed on, never a userId');
});
