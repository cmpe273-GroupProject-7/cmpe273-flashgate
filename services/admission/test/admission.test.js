import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Redis } from 'ioredis';
import { verifyAdmissionToken } from '@flashgate/common';
// The real ingress queue fills the waiting room, so these double as an ingress <-> admission contract test.
import { WaitingRoomQueue } from '../../ingress/src/queue.js';
import { Admitter, keys } from '../src/admitter.js';
import { AdmissionController } from '../src/controller.js';
import { tryConnect, uniqueEvent, cleanup, REDIS_URL } from './helpers.js';

const secret = 'test-secret';
let redis;
before(async () => { redis = await tryConnect(); });
after(async () => { await redis?.quit(); });

const skipIfNoRedis = (t) => { if (!redis) { t.skip(`Redis not reachable at ${REDIS_URL}`); return true; } };

async function fill(eventId, n) {
  const q = new WaitingRoomQueue(redis);
  const joined = [];
  for (let i = 1; i <= n; i++) joined.push(await q.join(eventId, `user-${i}`));
  return { q, joined };
}

test('admits oldest first and ingress reports ADMITTED with a valid token', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    const { q, joined } = await fill(eventId, 10);
    const admitter = new Admitter(redis, { secret });
    const res = await admitter.admit(eventId, 3);
    assert.equal(res.admitted, 3);
    assert.deepEqual(res.users.map((u) => u.seq), [1, 2, 3]);

    for (let i = 0; i < 3; i++) {
      const status = await q.status(joined[i].queueToken);
      assert.equal(status.state, 'ADMITTED');
      const claims = verifyAdmissionToken(status.admissionToken, { secret });
      assert.equal(claims.sub, `user-${i + 1}`);
      assert.equal(claims.eid, eventId);
      assert.equal(claims.qt, joined[i].queueToken);
      assert.equal(claims.seq, i + 1);
    }
    const fourth = await q.status(joined[3].queueToken);
    assert.deepEqual([fourth.state, fourth.position], ['WAITING', 1]);

    // A re-join after admission returns the same token and is not re-queued.
    const again = await q.join(eventId, 'user-1');
    assert.equal(again.queueToken, joined[0].queueToken);
    assert.equal(again.state, 'ADMITTED');
    assert.equal(await q.depth(eventId), 7);
  } finally { await cleanup(redis, eventId); }
});

test('admission order equals join order over the whole queue', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    await fill(eventId, 25);
    const admitter = new Admitter(redis, { secret });
    const seqs = [];
    for (const n of [4, 1, 7, 3, 10]) seqs.push(...(await admitter.admit(eventId, n)).users.map((u) => u.seq));
    assert.deepEqual(seqs, Array.from({ length: 25 }, (_, i) => i + 1));
    assert.equal((await admitter.admit(eventId, 5)).admitted, 0);
  } finally { await cleanup(redis, eventId); }
});

test('concurrent admitters never admit anyone twice', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const nodes = await Promise.all(Array.from({ length: 5 }, () => new Redis(REDIS_URL)));
  try {
    await fill(eventId, 60);
    const admitters = nodes.map((r) => new Admitter(r, { secret }));
    let total = 0;
    while (await redis.zcard(keys.queue(eventId))) {
      const results = await Promise.all(admitters.map((a) => a.admit(eventId, 7)));
      total += results.reduce((sum, r) => sum + r.admitted, 0);
    }
    assert.equal(total, 60);
    const admitted = await redis.hgetall(keys.admitted(eventId));
    assert.equal(Object.keys(admitted).length, 60);
    const jtis = Object.values(admitted).map((tok) => verifyAdmissionToken(tok, { secret }).jti);
    assert.equal(new Set(jtis).size, 60);
    assert.equal(await redis.hlen(keys.owners(eventId)), 0);
  } finally {
    await Promise.all(nodes.map((r) => r.quit()));
    await cleanup(redis, eventId);
  }
});

test('an entry without an owner is dropped instead of blocking the line', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    const { q, joined } = await fill(eventId, 3);
    await redis.hdel(keys.owners(eventId), joined[0].queueToken);
    const res = await new Admitter(redis, { secret }).admit(eventId, 2);
    assert.deepEqual([res.admitted, res.dropped], [1, 1]);
    assert.equal((await q.status(joined[0].queueToken)).state, 'EXPIRED');
    assert.equal((await q.status(joined[1].queueToken)).state, 'ADMITTED');
    assert.equal((await q.status(joined[2].queueToken)).position, 1);
  } finally { await cleanup(redis, eventId); }
});

test('controller admits at the fixed rate and publishes :admit_rate', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    await fill(eventId, 40);
    let clock = 0;
    const c = new AdmissionController(new Admitter(redis, { secret }), { rate: 10, events: [eventId], now: () => clock });

    clock += 1000;
    assert.equal(await c.tick(), 10);
    for (let i = 0; i < 4; i++) { clock += 250; await c.tick(); } // 4 x 2.5 credit -> 10 total
    assert.equal(await redis.zcard(keys.queue(eventId)), 20);
    clock += 150; // 1.5 credit: admits 1, carries 0.5
    assert.equal(await c.tick(), 1);
    clock += 50; // 0.5 + 0.5 = 1
    assert.equal(await c.tick(), 1);
    assert.equal(await redis.get(keys.admitRate(eventId)), '10');
  } finally { await cleanup(redis, eventId); }
});

test('controller does not bank credit while the queue is empty', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    let clock = 0;
    const c = new AdmissionController(new Admitter(redis, { secret }), { rate: 10, events: [eventId], now: () => clock });
    clock += 60_000;
    assert.equal(await c.tick(), 0); // a minute idle
    await fill(eventId, 50);
    clock += 1000;
    assert.equal(await c.tick(), 10); // not 500
  } finally { await cleanup(redis, eventId); }
});

test('controller discovers events from their queue keys', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    await fill(eventId, 1);
    const found = await new Admitter(redis, { secret }).discoverEvents();
    assert.ok(found.includes(eventId));
  } finally { await cleanup(redis, eventId); }
});

test('admission-order log records actual FIFO order across concurrent admitters', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const nodes = Array.from({ length: 3 }, () => new Redis(REDIS_URL));

  try {
    await fill(eventId, 30);
    const admitters = nodes.map((r) => new Admitter(r, { secret }));

    while (await redis.zcard(keys.queue(eventId))) {
      await Promise.all(admitters.map((a) => a.admit(eventId, 5)));
    }

    const order = await redis.lrange(keys.admissionOrder(eventId), 0, -1);
    const tokens = await redis.hmget(keys.admitted(eventId), ...order);

    const seqs = tokens.map((token) =>
      verifyAdmissionToken(token, { secret }).seq
    );

    assert.equal(order.length, 30);
    assert.equal(new Set(order).size, 30);
    assert.deepEqual(seqs, Array.from({ length: 30 }, (_, i) => i + 1));

    // No additional log entries should appear when the queue is empty.
    await admitters[0].admit(eventId, 5);
    assert.equal(await redis.llen(keys.admissionOrder(eventId)), 30);
  } finally {
    await Promise.all(nodes.map((r) => r.quit()));
    await cleanup(redis, eventId);
  }
});
