import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Redis } from 'ioredis';
import { WaitingRoomQueue } from '../../ingress/src/queue.js';
import { Admitter, keys } from '../src/admitter.js';
import { AdmissionController } from '../src/controller.js';
import { StaticFeedback, rateFor } from '../src/feedback.js';
import { buildApp } from '../src/app.js';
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

// ---------- feedback -> rate (no Redis needed) ----------

test('rateFor maps the feedback factor onto [minRate, baseRate]', () => {
  assert.equal(rateFor(1, { baseRate: 10, minRate: 2 }), 10);
  assert.equal(rateFor(0, { baseRate: 10, minRate: 2 }), 2);
  assert.equal(rateFor(0.5, { baseRate: 10, minRate: 2 }), 6);
  assert.equal(rateFor(7, { baseRate: 10 }), 10); // clamped
  assert.equal(rateFor(-1, { baseRate: 10 }), 0);
  assert.equal(rateFor(NaN, { baseRate: 10 }), 10); // garbage -> treated as healthy, never above base
  assert.equal(rateFor(0, { baseRate: 3, minRate: 5 }), 3); // a min above base can't raise the rate
});

// ---------- bounded in-flight ----------

test('admit never takes in-flight above the cap; the rest stay queued in order', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    const { q, joined } = await fill(eventId, 10);
    const admitter = new Admitter(redis, { secret, maxInflight: 4 });
    const res = await admitter.admit(eventId, 10);
    assert.deepEqual([res.admitted, res.inflight], [4, 4]);
    assert.equal(await redis.get(keys.inflight(eventId)), '4');
    assert.equal(await redis.zcard(keys.queue(eventId)), 6);
    assert.equal((await q.status(joined[3].queueToken)).state, 'ADMITTED');
    assert.deepEqual(
      [(await q.status(joined[4].queueToken)).state, (await q.status(joined[4].queueToken)).position], ['WAITING', 1],
    );
    assert.equal((await admitter.admit(eventId, 10)).admitted, 0);
  } finally { await cleanup(redis, eventId); }
});

test('release frees a slot for the next user; unknown tokens are a no-op', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    const { q, joined } = await fill(eventId, 3);
    const admitter = new Admitter(redis, { secret, maxInflight: 1 });
    assert.equal((await admitter.admit(eventId, 3)).admitted, 1);
    assert.deepEqual(await admitter.release(eventId, 'nope'), { released: false, inflight: 1 });
    assert.deepEqual(await admitter.release(eventId, joined[0].queueToken), { released: true, inflight: 0 });
    assert.equal(await redis.get(keys.inflight(eventId)), '0');
    const next = await admitter.admit(eventId, 3);
    assert.equal(next.admitted, 1);
    assert.equal(next.users[0].seq, 2);
    assert.equal((await q.status(joined[1].queueToken)).state, 'ADMITTED');
  } finally { await cleanup(redis, eventId); }
});

test('leases expire, so abandoned admissions stop counting as in flight', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    await fill(eventId, 4);
    let clock = 1_000_000;
    const admitter = new Admitter(redis, { secret, maxInflight: 2, leaseSeconds: 60, now: () => clock });
    assert.equal((await admitter.admit(eventId, 4)).admitted, 2);
    clock += 59_000;
    assert.equal((await admitter.admit(eventId, 4)).admitted, 0);
    clock += 2_000;
    // Even with nothing requested, the call expires leases and refreshes :inflight.
    assert.equal((await admitter.admit(eventId, 0)).inflight, 0);
    assert.equal(await admitter.inflight(eventId), 0);
    assert.equal((await admitter.admit(eventId, 4)).admitted, 2);
  } finally { await cleanup(redis, eventId); }
});

test('concurrent admitters together never exceed the in-flight cap', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const nodes = Array.from({ length: 5 }, () => new Redis(REDIS_URL));
  try {
    await fill(eventId, 80);
    const admitters = nodes.map((r) => new Admitter(r, { secret, maxInflight: 25 }));
    let total = 0;
    for (let round = 0; round < 4; round++) {
      const results = await Promise.all(admitters.map((a) => a.admit(eventId, 9)));
      total += results.reduce((sum, r) => sum + r.admitted, 0);
    }
    assert.equal(total, 25);
    assert.equal(await redis.hlen(keys.admitted(eventId)), 25);
    assert.equal(await redis.zcard(keys.leases(eventId)), 25);
    assert.equal(await redis.get(keys.inflight(eventId)), '25');
    // Still strictly oldest first: the admitted users are exactly seq 1..25.
    const left = await redis.zrange(keys.queue(eventId), 0, 0, 'WITHSCORES');
    assert.equal(Number(left[1]), 26);
  } finally {
    await Promise.all(nodes.map((r) => r.quit()));
    await cleanup(redis, eventId);
  }
});

// ---------- token bucket ----------

test('bucket banks at most `burst` tokens while idle', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    let clock = 0;
    const c = new AdmissionController(new Admitter(redis, { secret }), {
      rate: 10, burst: 25, events: [eventId], now: () => clock,
    });
    clock += 60_000;
    assert.equal(await c.tick(), 0);
    await fill(eventId, 100);
    clock += 100; // 25 banked (not 600) + 1
    assert.equal(await c.tick(), 25);
    clock += 1000; // bucket was spent down to 0 -> one second's worth
    assert.equal(await c.tick(), 10);
  } finally { await cleanup(redis, eventId); }
});

test('rate follows the feedback factor and is published to :admit_rate', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    await fill(eventId, 50);
    let clock = 0;
    const feedback = new StaticFeedback(0.5);
    const c = new AdmissionController(new Admitter(redis, { secret }), {
      rate: 10, minRate: 2, events: [eventId], feedback, now: () => clock,
    });
    clock += 1000;
    assert.equal(await c.tick(), 6); // 2 + (10 - 2) * 0.5
    assert.equal(await redis.get(keys.admitRate(eventId)), '6');
    feedback.set(0);
    clock += 1000;
    assert.equal(await c.tick(), 2);
    feedback.set(1);
    clock += 1000;
    assert.equal(await c.tick(), 10);
  } finally { await cleanup(redis, eventId); }
});

test('a failing feedback source keeps the last rate instead of speeding up', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    await fill(eventId, 50);
    let clock = 0;
    let fail = false;
    const feedback = { sample: () => { if (fail) throw new Error('prometheus down'); return 0.2; } };
    const c = new AdmissionController(new Admitter(redis, { secret }), {
      rate: 10, events: [eventId], feedback, now: () => clock,
    });
    clock += 1000;
    assert.equal(await c.tick(), 2);
    fail = true;
    clock += 1000;
    assert.equal(await c.tick(), 2);
    assert.equal(c.rate, 2);
  } finally { await cleanup(redis, eventId); }
});

test('controller pauses at the in-flight cap and resumes when slots free up', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    const { joined } = await fill(eventId, 30);
    let clock = 0;
    const admitter = new Admitter(redis, { secret, maxInflight: 8 });
    const c = new AdmissionController(admitter, { rate: 10, events: [eventId], now: () => clock });
    clock += 1000;
    assert.equal(await c.tick(), 8);
    clock += 1000;
    assert.equal(await c.tick(), 0); // full
    for (const j of joined.slice(0, 3)) await admitter.release(eventId, j.queueToken);
    clock += 100;
    assert.equal(await c.tick(), 3); // banked tokens (capped at burst) fill the 3 free slots
    assert.equal(await admitter.inflight(eventId), 8);
  } finally { await cleanup(redis, eventId); }
});

test('an event with nobody waiting and nobody admitted leaves the rounds; a new join brings it back (#117)', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    let clock = 0;
    const admitter = new Admitter(redis, { secret });
    admitter.discoverEvents = async () => ((await admitter.depth(eventId)) > 0 ? [eventId] : []); // only this test's event
    const c = new AdmissionController(admitter, { rate: 10, discoverEveryMs: 0, now: () => clock });
    const { joined } = await fill(eventId, 2);
    clock += 1000;
    assert.equal(await c.tick(), 2);
    assert.ok(c.events.has(eventId), 'kept while users hold slots');
    for (const j of joined) await admitter.release(eventId, j.queueToken);
    clock += 1000;
    await c.tick();
    assert.ok(!c.events.has(eventId), 'dropped: nobody waiting, nobody admitted');
    await new WaitingRoomQueue(redis).join(eventId, 'late-user'); // a new person (fill() reuses user-1..n)
    clock += 1000;
    assert.equal(await c.tick(), 1, 'a new join brings it back');
  } finally { await cleanup(redis, eventId); }
});

test('events named in ADMISSION_EVENTS are never dropped', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  try {
    const c = new AdmissionController(new Admitter(redis, { secret }), { rate: 10, events: [eventId], now: () => 1000 });
    await c.tick();
    assert.ok(c.events.has(eventId));
  } finally { await cleanup(redis, eventId); }
});

// ---------- HTTP ----------

test('POST /admission/release validates input and frees a lease', async (t) => {
  if (skipIfNoRedis(t)) return;
  const eventId = uniqueEvent();
  const { app, admitter } = buildApp({ redis, secret, rate: 5, maxInflight: 1, events: [eventId] });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/admission/release`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    const { joined } = await fill(eventId, 2);
    await admitter.admit(eventId, 2);
    assert.equal((await post({ eventId: '{bad}', queueToken: 'x' })).status, 400);
    assert.equal((await post({ eventId })).status, 400);
    const res = await post({ eventId, queueToken: joined[0].queueToken });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { released: true, inflight: 0 });
    const status = await (await fetch(`${base}/admission/status`)).json();
    assert.equal(status.maxInflight, 1);
  } finally {
    server.close();
    await cleanup(redis, eventId);
  }
});
