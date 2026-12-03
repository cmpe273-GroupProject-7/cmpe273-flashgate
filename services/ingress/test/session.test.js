import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { signTestSession, signTestToken, userIdForEmail } from '@flashgate/common';
import { buildApp } from '../src/app.js';
import { keys } from '../src/queue.js';
import { tryConnect, uniqueEvent, cleanup, REDIS_URL } from './helpers.js';

const SESSION_SECRET = 'ingress-session-test-secret';

let redis;
const servers = {};
before(async () => {
  redis = await tryConnect();
  if (!redis) return;
  for (const [name, authRequired] of [['open', false], ['required', true]]) {
    const server = buildApp({ redis, streamIntervalMs: 50, sessionSecret: SESSION_SECRET, authRequired }).app.listen(0);
    servers[name] = { server, base: `http://127.0.0.1:${server.address().port}` };
  }
});
after(async () => {
  for (const { server } of Object.values(servers)) server.close();
  await redis?.quit();
});

const skipIfNoRedis = (t) => { if (!redis) { t.skip(`Redis not reachable at ${REDIS_URL}`); return true; } };
const cookie = (email, secret = SESSION_SECRET) => `fg_session=${signTestSession({ email, secret })}`;

function join(server, body, session) {
  return fetch(`${servers[server].base}/queue/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(session ? { cookie: session } : {}) },
    body: JSON.stringify(body),
  });
}

/** Who ingress put in line for this event (owners hash: queue token -> userId). */
async function owners(eventId) {
  return Object.values(await redis.hgetall(keys.owners(eventId)));
}

test('signed in: the session user joins, whatever userId the body names (or without one)', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    const res = await join('open', { eventId, userId: 'someone-else' }, cookie('alice@example.com'));
    assert.equal(res.status, 200);
    assert.deepEqual(await owners(eventId), [userIdForEmail('alice@example.com')]);

    const again = await join('open', { eventId }, cookie('ALICE@example.com'));
    assert.equal(again.status, 200, 'userId may be left out when signed in');
    assert.equal((await again.json()).position, 1, 'same user, same place in line');
  } finally { await cleanup(redis, eventId); }
});

test('AUTH_REQUIRED=false (default): without a session the body userId is used, as before', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    assert.equal((await join('open', { eventId, userId: 'k6-user-1' })).status, 200);
    assert.deepEqual(await owners(eventId), ['k6-user-1']);
    assert.equal((await join('open', { eventId })).status, 400, 'no session and no userId');
  } finally { await cleanup(redis, eventId); }
});

test('AUTH_REQUIRED=true: no valid session is 401 sign_in_required and nobody is queued', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    for (const session of [undefined, 'fg_session=forged', cookie('alice@example.com', 'another-secret'),
      `fg_session=${signTestToken({ userId: 'alice', secret: SESSION_SECRET })}`]) {
      const res = await join('required', { eventId, userId: 'alice' }, session);
      assert.equal(res.status, 401, String(session));
      assert.equal((await res.json()).error, 'sign_in_required');
    }
    assert.deepEqual(await owners(eventId), []);

    const ok = await join('required', { eventId }, cookie('bob@example.com'));
    assert.equal(ok.status, 200);
    assert.deepEqual(await owners(eventId), [userIdForEmail('bob@example.com')]);
  } finally { await cleanup(redis, eventId); }
});

test('refused joins are counted in /metrics', async (t) => {
  if (skipIfNoRedis(t)) return;
  const metrics = await (await fetch(`${servers.required.base}/metrics`)).text();
  assert.match(metrics, /queue_joins_total\{outcome="sign_in_required"[^}]*\} [1-9]/);
});
