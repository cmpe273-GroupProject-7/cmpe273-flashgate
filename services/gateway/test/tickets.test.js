import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { signTestSession, userIdForEmail } from '@flashgate/common';
import { buildApp } from '../src/app.js';
import { tryConnect, listen, stubBooking, REDIS_URL } from './helpers.js';

// #145 rotating ticket codes and the door check, as the gateway routes them.

const SECRET = 'gateway-test-secret';
const SESSION_SECRET = 'gateway-session-test-secret';
const alice = { email: 'alice@example.com', id: userIdForEmail('alice@example.com') };
const bob = { email: 'bob@example.com', id: userIdForEmail('bob@example.com') };

let redis;
let booking;
let open;
let required;
before(async () => {
  redis = await tryConnect();
  if (!redis) return;
  booking = stubBooking();
  const deps = { redis, secret: SECRET, bookingUrl: booking.base, sessionSecret: SESSION_SECRET };
  open = listen(buildApp(deps).app);
  required = listen(buildApp({ ...deps, authRequired: true }).app);
});
after(async () => {
  await open?.close();
  await required?.close();
  await booking?.close();
  await redis?.quit();
});

const skipIfNoRedis = (t) => { if (!redis) { t.skip(`Redis not reachable at ${REDIS_URL}`); return true; } };
const cookie = (who) => `fg_session=${signTestSession({ email: who.email, secret: SESSION_SECRET })}`;

test('tickets need a session even with AUTH_REQUIRED=false, and go to booking as the signed-in user', async (t) => {
  if (skipIfNoRedis(t)) return;
  const before = booking.calls.length;
  for (const headers of [{}, { 'X-User-Id': alice.id }, { Cookie: 'fg_session=forged' }]) {
    const res = await fetch(`${open.base}/bookings/h-3/tickets`, { headers });
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.equal((await res.json()).error, 'sign_in_required');
  }
  assert.equal(booking.calls.length, before, 'nothing reached booking');

  for (const app of [open, required]) {
    const res = await fetch(`${app.base}/bookings/h-3/tickets`, { headers: { Cookie: cookie(bob), 'X-User-Id': alice.id } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal((await res.json()).tickets.length, 1);
    const call = booking.calls.at(-1);
    assert.deepEqual([call.path, call.headers['x-user-id']], ['/bookings/h-3/tickets', bob.id], 'the session user, not the header');
  }
});

test('check-in needs no session; the door key and code reach booking, which answers', async (t) => {
  if (skipIfNoRedis(t)) return;
  for (const app of [open, required]) {
    const res = await fetch(`${app.base}/bookings/check-in`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Door-Key': 'door-key' }, body: JSON.stringify({ code: 'FG1.1.1.x' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { valid: true, ticketId: '1' });
    const call = booking.calls.at(-1);
    assert.deepEqual([call.path, call.headers['x-door-key'], call.body.code], ['/bookings/check-in', 'door-key', 'FG1.1.1.x']);
  }
  const noKey = await fetch(`${open.base}/bookings/check-in`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"code":"x"}' });
  assert.equal(noKey.status, 401);
  assert.equal(booking.calls.at(-1).headers['x-door-key'], undefined);
});

const json = (who, body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...(who ? { Cookie: cookie(who) } : {}) }, body: JSON.stringify(body) });

test('my tickets need a session and reach booking as GET /tickets for the signed-in user', async (t) => {
  if (skipIfNoRedis(t)) return;
  const before = booking.calls.length;
  for (const headers of [{}, { 'X-User-Id': alice.id }]) {
    const res = await fetch(`${open.base}/bookings/tickets`, { headers });
    assert.deepEqual([res.status, (await res.json()).error], [401, 'sign_in_required']);
  }
  assert.equal(booking.calls.length, before, 'nothing reached booking');
  const res = await fetch(`${open.base}/bookings/tickets`, { headers: { Cookie: cookie(bob) } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal((await res.json()).tickets[0].received, true);
  const call = booking.calls.at(-1);
  assert.deepEqual([call.path, call.headers['x-user-id']], ['/tickets', bob.id], 'not taken for a hold id');
});

test('a transfer names the recipient by email; booking gets their user id and never the address', async (t) => {
  if (skipIfNoRedis(t)) return;
  const res = await fetch(`${open.base}/bookings/tickets/7/transfer`, json(alice, { toEmail: '  Bob@Example.com ', priceCents: 2500, extra: 'dropped' }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ticketId: '7', ownerId: bob.id, transfers: 1, transfersLeft: 1 });
  const call = booking.calls.at(-1);
  assert.deepEqual([call.path, call.headers['x-user-id'], call.body], ['/tickets/7/transfer', alice.id, { toUserId: bob.id, priceCents: 2500 }]);

  const missing = await fetch(`${open.base}/bookings/tickets/missing/transfer`, json(alice, { toEmail: bob.email }));
  assert.deepEqual([missing.status, (await missing.json()).error], [404, 'ticket_not_found'], "booking's answer comes back as is");
});

test('a transfer needs a session and a real email, and not your own', async (t) => {
  if (skipIfNoRedis(t)) return;
  const before = booking.calls.length;
  const anonymous = await fetch(`${open.base}/bookings/tickets/7/transfer`, json(null, { toEmail: bob.email }));
  assert.deepEqual([anonymous.status, (await anonymous.json()).error], [401, 'sign_in_required']);
  for (const toEmail of [undefined, '', 'bob', 'bob@', 42, `${'x'.repeat(250)}@example.com`]) {
    const res = await fetch(`${open.base}/bookings/tickets/7/transfer`, json(alice, { toEmail }));
    assert.deepEqual([res.status, (await res.json()).error], [400, 'bad_request'], String(toEmail));
  }
  const self = await fetch(`${open.base}/bookings/tickets/7/transfer`, json(alice, { toEmail: 'ALICE@example.com' }));
  assert.deepEqual([self.status, (await self.json()).error], [422, 'same_owner']);
  assert.equal(booking.calls.length, before, 'nothing reached booking');
});
