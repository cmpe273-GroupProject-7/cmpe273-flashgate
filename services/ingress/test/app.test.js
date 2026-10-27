import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { tryConnect, uniqueEvent, cleanup, REDIS_URL } from './helpers.js';
import { keys } from '../src/queue.js';

let redis, server, base;
before(async () => {
  redis = await tryConnect();
  if (!redis) return;
  const { app } = buildApp({ redis, streamIntervalMs: 50 });
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await redis?.quit(); });

const post = (path, body) => fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('join -> status over HTTP', async (t) => {
  if (!redis) return t.skip(`Redis not reachable at ${REDIS_URL}`);
  const eventId = uniqueEvent();
  try {
    const res = await post('/queue/join', { eventId, userId: 'alice' });
    assert.equal(res.status, 200);
    const joined = await res.json();
    assert.equal(joined.position, 1);
    assert.equal(joined.state, 'WAITING');

    const status = await (await fetch(`${base}/queue/status?token=${joined.queueToken}`)).json();
    assert.equal(status.state, 'WAITING');
    assert.equal(status.position, 1);
    assert.equal(typeof status.estimatedWaitSeconds, 'number');
  } finally { await cleanup(redis, eventId); }
});

test('bad input returns 400', async (t) => {
  if (!redis) return t.skip(`Redis not reachable at ${REDIS_URL}`);
  assert.equal((await post('/queue/join', { eventId: 'x' })).status, 400);
  assert.equal((await fetch(`${base}/queue/status?token=nope`)).status, 400);
  assert.equal((await fetch(`${base}/queue/stream?token=nope`)).status, 400);
});

test('SSE stream emits WAITING then ADMITTED and closes', async (t) => {
  if (!redis) return t.skip(`Redis not reachable at ${REDIS_URL}`);
  const eventId = uniqueEvent();
  try {
    const { queueToken } = await (await post('/queue/join', { eventId, userId: 'alice' })).json();
    const res = await fetch(`${base}/queue/stream?token=${queueToken}`);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);

    // Admit the user shortly after the stream opens.
    setTimeout(async () => {
      await redis.zrem(keys.queue(eventId), queueToken);
      await redis.hset(keys.admitted(eventId), queueToken, 'the-admission-jwt');
    }, 120);

    const text = await res.text(); // resolves when the server ends the stream
    const events = text.trim().split('\n\n').map((b) => JSON.parse(b.replace(/^data: /, '')));
    assert.equal(events[0].state, 'WAITING');
    assert.deepEqual(events.at(-1), { state: 'ADMITTED', admissionToken: 'the-admission-jwt' });
  } finally { await cleanup(redis, eventId); }
});

test('metrics expose queue_joins_total and queue_depth', async (t) => {
  if (!redis) return t.skip(`Redis not reachable at ${REDIS_URL}`);
  const eventId = uniqueEvent();
  try {
    await post('/queue/join', { eventId, userId: 'alice' });
    const text = await (await fetch(`${base}/metrics`)).text();
    assert.match(text, /queue_joins_total\{.*outcome="created".*\} \d+/);
    assert.match(text, new RegExp(`queue_depth\\{.*event="${eventId}".*\\} 1`));
  } finally { await cleanup(redis, eventId); }
});
