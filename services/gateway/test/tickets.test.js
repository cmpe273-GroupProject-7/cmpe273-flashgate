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
