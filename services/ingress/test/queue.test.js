import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Redis } from 'ioredis';
import { signAdmissionToken } from '@flashgate/common';
import {
  WaitingRoomQueue, keys, eventIdFromToken, newQueueToken, admissionTokenExpiryMs, admissionTokenJti, usedKey, BadInput,
} from '../src/queue.js';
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

// What admission does for one user: ZREM from the queue, HSET a real signed token into :admitted.
async function admit(eventId, joined, userId, { ttlSeconds = 300, now = Date.now() } = {}) {
  const jwt = signAdmissionToken(
    { userId, eventId, queueToken: joined.queueToken, seq: joined.sequence },
    { secret: 'test-secret', ttlSeconds, now },
  );
  await redis.zrem(keys.queue(eventId), joined.queueToken);
  await redis.hset(keys.admitted(eventId), joined.queueToken, jwt);
  return jwt;
}

test('admissionTokenExpiryMs reads exp without the secret and tolerates garbage', () => {
  const jwt = signAdmissionToken({ userId: 'u', eventId: 'e', queueToken: 'q', seq: 1 },
    { secret: 's', ttlSeconds: 300, now: 1_000_000 });
  assert.equal(admissionTokenExpiryMs(jwt), 1_300_000);
  assert.equal(admissionTokenExpiryMs('jwt.goes.here'), null);
  assert.equal(admissionTokenExpiryMs(undefined), null);
});

test('#92: re-joining while the admission token is still valid returns the same token', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const q = new WaitingRoomQueue(redis);
  try {
    const a = await q.join(eventId, 'alice');
    const jwt = await admit(eventId, a, 'alice');
    const again = await q.join(eventId, 'alice');
    assert.equal(again.queueToken, a.queueToken);
    assert.equal(again.state, 'ADMITTED');
    assert.equal(again.alreadyJoined, true);
    assert.equal((await q.status(again.queueToken)).admissionToken, jwt);
    assert.equal(await q.depth(eventId), 0);
  } finally { await cleanup(redis, eventId); }
});

test('#92: re-joining after the admission token expired puts the user at the back of the line', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  let clock = Date.now();
  const q = new WaitingRoomQueue(redis, { now: () => clock });
  try {
    const a = await q.join(eventId, 'alice');
    await admit(eventId, a, 'alice', { ttlSeconds: 300, now: clock });
    const b = await q.join(eventId, 'bob');
    const c = await q.join(eventId, 'carol');

    clock += 301_000; // past alice's token expiry
    const rejoin = await q.join(eventId, 'alice');
    assert.notEqual(rejoin.queueToken, a.queueToken);
    assert.equal(rejoin.state, 'WAITING');
    assert.equal(rejoin.alreadyJoined, false);
    assert.equal(rejoin.sequence, 4); // a new sequence number, behind bob and carol
    assert.equal(rejoin.position, 3);
    assert.deepEqual(await redis.zrange(keys.queue(eventId), 0, -1), [b.queueToken, c.queueToken, rejoin.queueToken]);
    assert.equal(await redis.hget(keys.owners(eventId), rejoin.queueToken), 'alice');
    assert.equal(await redis.get(keys.user(eventId, 'alice')), rejoin.queueToken);

    // Joining again is idempotent for the new place, and the old admission stays recorded as history.
    const again = await q.join(eventId, 'alice');
    assert.equal(again.queueToken, rejoin.queueToken);
    assert.equal(again.alreadyJoined, true);
    assert.ok(await redis.hget(keys.admitted(eventId), a.queueToken));

    // Admitted again with a fresh token: the user can book.
    const fresh = await admit(eventId, rejoin, 'alice', { now: clock });
    assert.deepEqual(await q.status(rejoin.queueToken), { state: 'ADMITTED', admissionToken: fresh });
  } finally { await cleanup(redis, eventId); }
});

test('admissionTokenJti reads the jti claim, or null', () => {
  const jwt = signAdmissionToken({ userId: 'u', eventId: 'e', queueToken: 'q', seq: 1 }, { secret: 's', jti: 'abc-123' });
  assert.equal(admissionTokenJti(jwt), 'abc-123');
  assert.equal(admissionTokenJti('jwt.goes.here'), null);
  assert.equal(admissionTokenJti(undefined), null);
});

test('re-joining after the pass was used for a reservation puts the user at the back of the line (one pass = one turn)', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const q = new WaitingRoomQueue(redis);
  let jti;
  try {
    const a = await q.join(eventId, 'alice');
    const jwt = await admit(eventId, a, 'alice');
    jti = admissionTokenJti(jwt);
    const b = await q.join(eventId, 'bob');

    // Still valid and unused: same pass (a refresh or second tab never costs the turn).
    assert.equal((await q.join(eventId, 'alice')).queueToken, a.queueToken);

    await redis.set(usedKey(jti), 'reserve-key-1', 'EX', 300); // what the gateway writes on reserve
    const rejoin = await q.join(eventId, 'alice');
    assert.notEqual(rejoin.queueToken, a.queueToken);
    assert.equal(rejoin.state, 'WAITING');
    assert.equal(rejoin.alreadyJoined, false);
    assert.equal(rejoin.position, 2); // behind bob
    assert.deepEqual(await redis.zrange(keys.queue(eventId), 0, -1), [b.queueToken, rejoin.queueToken]);

    // Joining again keeps the new place.
    const again = await q.join(eventId, 'alice');
    assert.equal(again.queueToken, rejoin.queueToken);
    assert.equal(again.alreadyJoined, true);
  } finally {
    if (jti) await redis.del(usedKey(jti));
    await cleanup(redis, eventId);
  }
});

test('#92: a user whose token is EXPIRED (in neither queue nor admitted) can join again', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const q = new WaitingRoomQueue(redis);
  try {
    const a = await q.join(eventId, 'alice');
    await redis.zrem(keys.queue(eventId), a.queueToken); // e.g. admission dropped it
    assert.equal((await q.status(a.queueToken)).state, 'EXPIRED');
    const rejoin = await q.join(eventId, 'alice');
    assert.notEqual(rejoin.queueToken, a.queueToken);
    assert.equal(rejoin.state, 'WAITING');
    assert.equal(rejoin.sequence, 2);
  } finally { await cleanup(redis, eventId); }
});

test('#92: 50 concurrent re-joins after expiry across 5 ingress nodes create exactly one new place', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const later = Date.now() + 301_000;
  const nodes = await Promise.all(Array.from({ length: 5 }, async () => {
    const r = new Redis(REDIS_URL);
    return { r, q: new WaitingRoomQueue(r, { now: () => later }) };
  }));
  try {
    const a = await nodes[0].q.join(eventId, 'alice');
    await admit(eventId, a, 'alice', { ttlSeconds: 300 });
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => nodes[i % nodes.length].q.join(eventId, 'alice')),
    );
    const tokens = new Set(results.map((r) => r.queueToken));
    assert.equal(tokens.size, 1);
    assert.ok(!tokens.has(a.queueToken));
    assert.equal(results.filter((r) => !r.alreadyJoined).length, 1);
    assert.equal(await nodes[0].q.depth(eventId), 1);
    assert.ok(results.every((r) => r.sequence === 2 && r.state === 'WAITING'));
  } finally {
    await cleanup(redis, eventId);
    await Promise.all(nodes.map((n) => n.r.quit()));
  }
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
