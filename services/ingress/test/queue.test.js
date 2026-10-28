import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Redis } from 'ioredis';
import { WaitingRoomQueue, keys, eventIdFromToken, newQueueToken, BadInput } from '../src/queue.js';
import { tryConnect, uniqueEvent, cleanup, REDIS_URL } from './helpers.js';

let redis;
before(async () => { redis = await tryConnect(); });
after(async () => { await redis?.quit(); });

const skipIfNoRedis = (t) => { if (!redis) { t.skip(`Redis not reachable at ${REDIS_URL}`); return true; } };

test('token encodes the event id and rejects garbage', () => {
  const t = newQueueToken('evt-1');
  assert.equal(eventIdFromToken(t), 'evt-1');
  assert.equal(eventIdFromToken('nope'), null);
  assert.equal(eventIdFromToken('a.b.c'), null);
  assert.equal(eventIdFromToken(undefined), null);
});

test('join assigns strictly increasing sequence numbers and positions', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const q = new WaitingRoomQueue(redis);
  try {
    const a = await q.join(eventId, 'alice');
    const b = await q.join(eventId, 'bob');
    const c = await q.join(eventId, 'carol');
    assert.deepEqual([a.sequence, b.sequence, c.sequence], [1, 2, 3]);
    assert.deepEqual([a.position, b.position, c.position], [1, 2, 3]);
    assert.equal((await q.status(c.queueToken)).state, 'WAITING');
  } finally { await cleanup(redis, eventId); }
});

test('joining twice is idempotent: same token, same place', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const q = new WaitingRoomQueue(redis);
  try {
    const first = await q.join(eventId, 'alice');
    await q.join(eventId, 'bob');
    const again = await q.join(eventId, 'alice');
    assert.equal(again.queueToken, first.queueToken);
    assert.equal(again.sequence, first.sequence);
    assert.equal(again.alreadyJoined, true);
    assert.equal(await q.depth(eventId), 2);
    assert.equal(await redis.hget(keys.owners(eventId), first.queueToken), 'alice');
  } finally { await cleanup(redis, eventId); }
});

test('FIFO under load: 500 concurrent joins across 5 simulated ingress nodes', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  // Separate connections + queue instances stand in for separate ingress nodes.
  const nodes = await Promise.all(Array.from({ length: 5 }, async () => {
    const r = new Redis(REDIS_URL);
    return { r, q: new WaitingRoomQueue(r) };
  }));
  try {
    const N = 500;
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) => nodes[i % nodes.length].q.join(eventId, `user-${i}`)),
    );

    // Every user got a unique sequence number and together they cover exactly 1..N (no gaps, no dupes).
    const seqs = results.map((r) => r.sequence).sort((a, b) => a - b);
    assert.deepEqual(seqs, Array.from({ length: N }, (_, i) => i + 1));

    // The sorted set order equals sequence order, and each user's position matches their sequence.
    const order = await redis.zrange(keys.queue(eventId), 0, -1);
    const bySeq = [...results].sort((a, b) => a.sequence - b.sequence).map((r) => r.queueToken);
    assert.deepEqual(order, bySeq);
    for (const r of results) {
      const s = await nodes[0].q.status(r.queueToken);
      assert.equal(s.position, r.sequence);
    }
  } finally {
    await cleanup(redis, eventId);
    await Promise.all(nodes.map((n) => n.r.quit()));
  }
});

test('same user joining 50 times concurrently gets exactly one place', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const q = new WaitingRoomQueue(redis);
  try {
    const results = await Promise.all(Array.from({ length: 50 }, () => q.join(eventId, 'eager-beaver')));
    assert.equal(new Set(results.map((r) => r.queueToken)).size, 1);
    assert.equal(results.filter((r) => !r.alreadyJoined).length, 1);
    assert.equal(await q.depth(eventId), 1);
  } finally { await cleanup(redis, eventId); }
});

test('position moves up as people ahead are admitted; ADMITTED exposes the admission token', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const q = new WaitingRoomQueue(redis);
  try {
    const a = await q.join(eventId, 'alice');
    const b = await q.join(eventId, 'bob');
    // What the admission service will do: remove from queue, record the admission token.
    await redis.zrem(keys.queue(eventId), a.queueToken);
    await redis.hset(keys.admitted(eventId), a.queueToken, 'jwt.goes.here');

    assert.deepEqual(await q.status(a.queueToken), { state: 'ADMITTED', admissionToken: 'jwt.goes.here' });
    assert.equal((await q.status(b.queueToken)).position, 1);

    // An admitted user who re-joins is not put back in line.
    const rejoin = await q.join(eventId, 'alice');
    assert.equal(rejoin.state, 'ADMITTED');
    assert.equal(await q.depth(eventId), 1);
  } finally { await cleanup(redis, eventId); }
});

test('estimated wait uses the admission rate from Redis, with a default fallback', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const q = new WaitingRoomQueue(redis, { defaultAdmitRate: 10 });
  try {
    let last;
    for (let i = 0; i < 25; i++) last = await q.join(eventId, `u${i}`);
    assert.equal((await q.status(last.queueToken)).estimatedWaitSeconds, 3); // ceil(25/10)
    await redis.set(keys.admitRate(eventId), '5');
    assert.equal((await q.status(last.queueToken)).estimatedWaitSeconds, 5); // ceil(25/5)
  } finally { await cleanup(redis, eventId); }
});

test('rejects bad ids (also blocks key injection)', async (t) => {
  if (skipIfNoRedis(t)) return;
  const q = new WaitingRoomQueue(redis);
  await assert.rejects(q.join('evt}:x', 'alice'), BadInput);
  await assert.rejects(q.join('evt-1', ''), BadInput);
  await assert.rejects(q.status('garbage'), BadInput);
});
