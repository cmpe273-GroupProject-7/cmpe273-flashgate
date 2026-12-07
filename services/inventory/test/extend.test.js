import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { createPool } from '@flashgate/common';
import { InventoryStore, ensureExtensionColumn, EXTEND_SECONDS } from '../src/store.js';
import { tryConnect, seedEvent, cleanup, DATABASE_URL } from './helpers.js';

// #141 "Extend +60s": one extension per HELD hold, owner only, never reviving an expired hold.

let pool;
let store;
before(async () => {
  pool = await tryConnect();
  if (pool) store = new InventoryStore(pool, { holdTtlSeconds: 300 });
});
after(async () => { await pool?.end(); });

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };
const code = async (promise) => { try { await promise; return 'ok'; } catch (err) { return err.code; } };
const newHold = (eventId, extra = {}) => store.hold({ eventId, userId: 'alice', quantity: 2, holdId: randomUUID(), ...extra });
const holdRow = async (holdId) => (await pool.query('SELECT status, expires_at, extended_at FROM holds WHERE id = $1', [holdId])).rows[0];

test('extend moves expiresAt back by 60 s once; asking again changes nothing', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 4);
  try {
    const hold = await newHold(eventId);
    const first = await store.extend(hold.holdId, { userId: 'alice' });
    assert.equal(first.replayed, false);
    assert.equal(Date.parse(first.expiresAt) - Date.parse(hold.expiresAt), EXTEND_SECONDS * 1000);
    assert.deepEqual({ ...first, replayed: undefined, expiresAt: undefined }, { ...hold, replayed: undefined, expiresAt: undefined });
    assert.ok((await holdRow(hold.holdId)).extended_at instanceof Date);

    const again = await store.extend(hold.holdId, { userId: 'alice' });
    assert.equal(again.replayed, true);
    assert.equal(again.expiresAt, first.expiresAt, 'a second extension is not granted');
    assert.equal((await store.get(hold.holdId)).expiresAt, first.expiresAt);
  } finally { await cleanup(pool, eventId); }
});

test('concurrent extends of one hold extend it exactly once', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 2);
  try {
    const hold = await newHold(eventId);
    const results = await Promise.all(Array.from({ length: 10 }, () => store.extend(hold.holdId, { userId: 'alice' })));
    assert.equal(results.filter((r) => !r.replayed).length, 1);
    assert.equal(new Set(results.map((r) => r.expiresAt)).size, 1);
    assert.equal(Date.parse(results[0].expiresAt) - Date.parse(hold.expiresAt), EXTEND_SECONDS * 1000);
  } finally { await cleanup(pool, eventId); }
});

test("only the owner may extend; someone else's hold looks missing; bad input is 400", async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 2);
  try {
    const hold = await newHold(eventId);
    assert.equal(await code(store.extend(hold.holdId, { userId: 'mallory' })), 'hold_not_found');
    assert.equal(await code(store.extend(randomUUID(), { userId: 'alice' })), 'hold_not_found');
    assert.equal(await code(store.extend('not-a-uuid', { userId: 'alice' })), 'bad_request');
    assert.equal(await code(store.extend(hold.holdId, {})), 'bad_request');
    assert.equal(await code(store.extend(hold.holdId, { userId: 'has spaces' })), 'bad_request');
    const row = await holdRow(hold.holdId);
    assert.equal(row.extended_at, null, 'nothing changed');
    assert.equal(row.expires_at.toISOString(), hold.expiresAt);
  } finally { await cleanup(pool, eventId); }
});

test('an expired hold is never revived, and the expiry worker still releases it', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 2);
  try {
    const hold = await newHold(eventId);
    await pool.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`, [hold.holdId]);
    assert.equal(await code(store.extend(hold.holdId, { userId: 'alice' })), 'hold_expired');
    assert.equal((await holdRow(hold.holdId)).extended_at, null);

    const released = (await store.expireBatch(1000)).filter((r) => r.holdId === hold.holdId);
    assert.equal(released.length, 1);
    assert.equal(released[0].status, 'EXPIRED');
    assert.equal(await code(store.extend(hold.holdId, { userId: 'alice' })), 'hold_not_extendable', 'EXPIRED stays EXPIRED');
  } finally { await cleanup(pool, eventId); }
});

test('an extended hold outlives its original deadline; the worker expires it only after the new one', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 2);
  try {
    const hold = await newHold(eventId);
    // Original deadline 1 s from now; the extension makes it 61 s.
    await pool.query(`UPDATE holds SET expires_at = now() + interval '1 second' WHERE id = $1`, [hold.holdId]);
    await store.extend(hold.holdId, { userId: 'alice' });
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual((await store.expireBatch(1000)).filter((r) => r.holdId === hold.holdId), [], 'not expired at the old deadline');
    assert.equal((await holdRow(hold.holdId)).status, 'HELD');

    await pool.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`, [hold.holdId]);
    assert.equal((await store.expireBatch(1000)).filter((r) => r.holdId === hold.holdId).length, 1, 'expired after the new one');
  } finally { await cleanup(pool, eventId); }
});

test('holds that left HELD are not extended (payment started, released, confirmed)', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 6);
  try {
    const pending = await newHold(eventId);
    await pool.query(`UPDATE holds SET status = 'PAYMENT_PENDING' WHERE id = $1`, [pending.holdId]);
    const released = await newHold(eventId);
    await store.release(released.holdId);
    const confirmed = await newHold(eventId);
    await store.confirm(confirmed.holdId, { paymentId: 'pay_1' });

    for (const { holdId } of [pending, released, confirmed]) {
      assert.equal(await code(store.extend(holdId, { userId: 'alice' })), 'hold_not_extendable', holdId);
      assert.equal((await holdRow(holdId)).extended_at, null);
    }
  } finally { await cleanup(pool, eventId); }
});

/**
 * A schema of its own with holds/tickets copied from the real ones minus extended_at, like a database created before
 * #141. The shared test tables are never altered, so other test files running in parallel are not affected.
 */
async function legacySchema() {
  const schema = `legacy_${randomBytes(4).toString('hex')}`;
  await pool.query(`CREATE SCHEMA ${schema}`);
  // INCLUDING ALL keeps the primary key, which the hold view's GROUP BY relies on (no foreign keys are copied).
  await pool.query(`CREATE TABLE ${schema}.holds (LIKE public.holds INCLUDING ALL)`);
  await pool.query(`ALTER TABLE ${schema}.holds DROP COLUMN extended_at`);
  await pool.query(`CREATE TABLE ${schema}.tickets (LIKE public.tickets INCLUDING ALL)`);
  const legacy = createPool({ connectionString: DATABASE_URL, max: 2, options: `-c search_path=${schema}` });
  legacy.on('error', () => {});
  const hasColumn = async () => (await pool.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'holds' AND column_name = 'extended_at'`,
    [schema],
  )).rowCount === 1;
  return {
    pool: legacy,
    hasColumn,
    drop: async () => { await legacy.end(); await pool.query(`DROP SCHEMA ${schema} CASCADE`); },
  };
}

test('ensureExtensionColumn adds holds.extended_at to an older database, once', async (t) => {
  if (skipIfNoPg(t)) return;
  const legacy = await legacySchema();
  try {
    assert.equal(await legacy.hasColumn(), false);
    const results = await Promise.all([ensureExtensionColumn(legacy.pool), ensureExtensionColumn(legacy.pool)]);
    assert.deepEqual(results.sort(), [false, true], 'two replicas starting together: one adds it');
    assert.equal(await legacy.hasColumn(), true);
    assert.equal(await ensureExtensionColumn(legacy.pool), false);
    assert.equal(await ensureExtensionColumn(pool), false, 'the current schema already has it');
  } finally { await legacy.drop(); }
});

test('on an older database every other operation works without the column, and extend adds it on first use', async (t) => {
  if (skipIfNoPg(t)) return;
  const legacy = await legacySchema();
  try {
    const holdId = randomUUID();
    await legacy.pool.query(
      `INSERT INTO holds (id, event_id, user_id, expires_at, idempotency_key) VALUES ($1::uuid, 'evt-x', 'alice', now() + interval '5 minutes', $1::text)`,
      [holdId],
    );
    const old = new InventoryStore(legacy.pool);
    const before = await old.get(holdId);
    assert.equal(before.status, 'HELD');

    const extended = await old.extend(holdId, { userId: 'alice' });
    assert.equal(await legacy.hasColumn(), true);
    assert.equal(Date.parse(extended.expiresAt) - Date.parse(before.expiresAt), EXTEND_SECONDS * 1000);
    assert.equal((await old.extend(holdId, { userId: 'alice' })).replayed, true);
  } finally { await legacy.drop(); }
});
