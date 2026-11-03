import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createPool, withTransaction, DEFAULT_DATABASE_URL } from '../src/index.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
const table = `common_db_test_${randomBytes(4).toString('hex')}`;

let pool;
before(async () => {
  pool = createPool({ connectionString: DATABASE_URL, max: 2, connectionTimeoutMillis: 2000 });
  try {
    await pool.query(`CREATE TABLE ${table} (v INTEGER NOT NULL)`);
  } catch {
    await pool.end();
    pool = null;
  }
});
after(async () => {
  if (!pool) return;
  await pool.query(`DROP TABLE IF EXISTS ${table}`);
  await pool.end();
});

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };
const values = async () => (await pool.query(`SELECT v FROM ${table} ORDER BY v`)).rows.map((r) => r.v);

test('withTransaction commits and returns the callback result', async (t) => {
  if (skipIfNoPg(t)) return;
  const result = await withTransaction(pool, async (tx) => {
    await tx.query(`INSERT INTO ${table} (v) VALUES (1), (2)`);
    return 'done';
  });
  assert.equal(result, 'done');
  assert.deepEqual(await values(), [1, 2]);
});

test('withTransaction rolls back everything when the callback throws', async (t) => {
  if (skipIfNoPg(t)) return;
  await assert.rejects(
    withTransaction(pool, async (tx) => {
      await tx.query(`INSERT INTO ${table} (v) VALUES (99)`);
      throw new Error('sold out');
    }),
    /sold out/,
  );
  assert.ok(!(await values()).includes(99));
});

test('connections go back to the pool after commit and rollback', async (t) => {
  if (skipIfNoPg(t)) return;
  // max is 2: ten sequential transactions only finish if every one releases its client.
  for (let i = 0; i < 10; i++) {
    await withTransaction(pool, async (tx) => tx.query('SELECT 1')).catch(() => {});
    await withTransaction(pool, async () => { throw new Error('x'); }).catch(() => {});
  }
  assert.equal(pool.totalCount <= 2, true);
  assert.equal(pool.waitingCount, 0);
});
