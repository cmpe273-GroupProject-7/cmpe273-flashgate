import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPool } from '@flashgate/common';
import { InventoryStore } from '../src/store.js';
import { buildApp } from '../src/app.js';
import { tryConnect, seedEvent, cleanup, ticketCounts, listen, DATABASE_URL } from './helpers.js';

// J4: every release writes one inventory-released row, and the expiry worker returns abandoned seats.
// The worker is global (all events), so this package runs its test files one at a time (--test-concurrency=1).

let pool;
let store;
before(async () => {
  pool = await tryConnect();
  if (pool) store = new InventoryStore(pool);
});
after(async () => { await pool?.end(); });

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };
const req = (eventId, extra = {}) => ({ eventId, userId: 'alice', quantity: 2, holdId: randomUUID(), ...extra });
const backdate = (where, params) => pool.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE ${where}`, params);
const releasedRows = async (holdId) =>
  (await pool.query(`SELECT event_id, payload FROM outbox WHERE key = $1 AND topic = 'inventory-released'`, [holdId])).rows;
const statusOf = async (holdId) => (await pool.query('SELECT status FROM holds WHERE id = $1', [holdId])).rows[0].status;
const mine = (released, eventId) => released.filter((r) => r.eventId === eventId);

test('a release writes exactly one inventory-released row carrying the saga reason and userId', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 4);
  try {
    const hold = await store.hold(req(eventId));
    await store.release(hold.holdId, { reason: 'PAYMENT_TIMEOUT' });
    await store.release(hold.holdId, { reason: 'PAYMENT_TIMEOUT' }); // replay: no second event

    const rows = await releasedRows(hold.holdId);
    assert.equal(rows.length, 1);
    assert.match(rows[0].event_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(rows[0].payload, { holdId: hold.holdId, eventId, ticketIds: hold.ticketIds, reason: 'PAYMENT_TIMEOUT', userId: 'alice' });
  } finally { await cleanup(pool, eventId); }
});

test('expireBatch frees only HELD holds past expires_at; PAYMENT_PENDING, CONFIRMED and fresh holds stay', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 10);
  try {
    const abandoned = await store.hold(req(eventId));
    const fresh = await store.hold(req(eventId));
    const paying = await store.hold(req(eventId));
    const confirmed = await store.hold(req(eventId));
    await store.confirm(confirmed.holdId);
    await pool.query(`UPDATE holds SET status = 'PAYMENT_PENDING' WHERE id = $1`, [paying.holdId]);
    await backdate('id = ANY($1::uuid[])', [[abandoned.holdId, paying.holdId, confirmed.holdId]]);

    const released = mine(await store.expireBatch(100), eventId);
    assert.deepEqual(released, [{ holdId: abandoned.holdId, eventId, status: 'EXPIRED', reason: 'EXPIRED', ticketIds: abandoned.ticketIds }]);
    assert.deepEqual(
      [await statusOf(abandoned.holdId), await statusOf(fresh.holdId), await statusOf(paying.holdId), await statusOf(confirmed.holdId)],
      ['EXPIRED', 'HELD', 'PAYMENT_PENDING', 'CONFIRMED'],
    );
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 4, HELD: 4, SOLD: 2 });
    assert.deepEqual((await releasedRows(abandoned.holdId)).map((r) => r.payload.reason), ['EXPIRED']);
    assert.deepEqual(mine(await store.expireBatch(100), eventId), [], 'a second run finds nothing');

    // The abandoned seats are back on sale (drill D4 in miniature).
    assert.equal((await store.hold(req(eventId, { quantity: 4 }))).ticketIds.length, 4);
  } finally { await cleanup(pool, eventId); }
});

test('4 replicas expiring 200 abandoned holds at once: each hold expires once, one event each, all seats back', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 200);
  const replicas = Array.from({ length: 4 }, () => {
    const replicaPool = createPool({ connectionString: DATABASE_URL, max: 4 });
    return { pool: replicaPool, store: new InventoryStore(replicaPool) };
  });
  try {
    const holds = await Promise.all(Array.from({ length: 200 }, (_, i) => store.hold(req(eventId, { userId: `user-${i}`, quantity: 1 }))));
    await backdate('event_id = $1', [eventId]);

    const drain = async (s) => {
      const out = [];
      for (let batch; (batch = await s.expireBatch(20)).length;) out.push(...batch);
      return out;
    };
    const released = mine((await Promise.all(replicas.map((r) => drain(r.store)))).flat(), eventId);

    assert.equal(released.length, 200);
    assert.equal(new Set(released.map((r) => r.holdId)).size, 200, 'a hold was expired twice');
    assert.deepEqual(new Set(released.map((r) => r.holdId)), new Set(holds.map((h) => h.holdId)));
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 200, HELD: 0, SOLD: 0 });
    const { rows: [counts] } = await pool.query(
      `SELECT count(*)::int AS events, count(DISTINCT key)::int AS holds FROM outbox
       WHERE topic = 'inventory-released' AND key IN (SELECT id::text FROM holds WHERE event_id = $1)`,
      [eventId],
    );
    assert.deepEqual(counts, { events: 200, holds: 200 });
  } finally {
    for (const r of replicas) await r.pool.end();
    await cleanup(pool, eventId);
  }
});

test('the worker racing a saga release on the same expired holds: one winner and one event per hold', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 50);
  const otherPool = createPool({ connectionString: DATABASE_URL, max: 8 });
  const saga = new InventoryStore(otherPool);
  try {
    const holds = await Promise.all(Array.from({ length: 50 }, (_, i) => store.hold(req(eventId, { userId: `user-${i}`, quantity: 1 }))));
    await backdate('event_id = $1', [eventId]);

    await Promise.all([
      (async () => { while ((await store.expireBatch(5)).length); })(),
      ...holds.map((h) => saga.release(h.holdId, { reason: 'PAYMENT_FAILED' })),
    ]);

    for (const h of holds) {
      assert.ok(['EXPIRED', 'RELEASED'].includes(await statusOf(h.holdId)));
      assert.equal((await releasedRows(h.holdId)).length, 1, `hold ${h.holdId}`);
    }
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 50, HELD: 0, SOLD: 0 });
  } finally {
    await otherPool.end();
    await cleanup(pool, eventId);
  }
});

test('the running worker expires an abandoned hold on its own and counts it in /metrics', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 2);
  const { app, expirer } = buildApp({ pool, expiryIntervalMs: 50 });
  const server = listen(app);
  try {
    const hold = await store.hold(req(eventId));
    await backdate('id = $1', [hold.holdId]);

    expirer.start();
    const deadline = Date.now() + 5000;
    while ((await statusOf(hold.holdId)) !== 'EXPIRED' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expirer.stop();
    assert.equal(await statusOf(hold.holdId), 'EXPIRED');

    const metrics = await (await fetch(`${server.base}/metrics`)).text();
    assert.match(metrics, /inventory_holds_expired_total\{[^}]*\} [1-9]/);
    assert.match(metrics, /db_query_duration_seconds_count\{[^}]*operation="expire_batch"[^}]*\} [1-9]/);
  } finally {
    expirer.stop();
    await server.close();
    await cleanup(pool, eventId);
  }
});
