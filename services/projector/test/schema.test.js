// #134 on a database created before sections existed (the AWS one: deploys do not re-run schema.sql).
// The projector must add the schema at start-up instead of failing with "relation sections does not exist".
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createPool, DEFAULT_DATABASE_URL } from '@flashgate/common';
import { ensureSectionsSchema, SECTIONS_SQL } from '../src/schema.js';
import { countSeats } from '../src/projector.js';
import { initializeReadModel } from '../src/bootstrap.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
const SCHEMA = readFileSync(new URL('../../../contracts/db/schema.sql', import.meta.url), 'utf8');
const squash = (sql) => sql.replace(/\s+/g, ' ').trim();

let admin = null;

before(async () => {
  const candidate = createPool({ connectionString: DATABASE_URL, max: 2, connectionTimeoutMillis: 2000 });
  candidate.on('error', () => {});
  let client;
  try {
    client = await candidate.connect();
  } catch {
    await candidate.end();
    return;
  }
  try {
    await client.query('SELECT pg_advisory_lock(273001)');
    await client.query(SCHEMA);
  } finally {
    await client.query('SELECT pg_advisory_unlock(273001)').catch(() => {});
    client.release();
  }
  admin = candidate;
});

after(async () => {
  if (admin) await admin.end();
});

/** A pool on a fresh Postgres schema holding only the v1 events and tickets tables (no sections). */
async function oldDatabase() {
  const name = `test_proj_${randomBytes(4).toString('hex')}`;
  await admin.query(`CREATE SCHEMA ${name}`);
  await admin.query(`CREATE TABLE ${name}.events (LIKE public.events INCLUDING ALL)`);
  await admin.query(`CREATE TABLE ${name}.tickets (LIKE public.tickets INCLUDING ALL)`);
  await admin.query(`ALTER TABLE ${name}.tickets DROP COLUMN section_id`);
  const pool = createPool({ connectionString: DATABASE_URL, options: `-c search_path=${name}`, max: 4 });
  pool.dispose = async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${name} CASCADE`);
  };
  return pool;
}

test('SECTIONS_SQL is the same as the sections statements in contracts/db/schema.sql', () => {
  const schema = squash(SCHEMA);
  for (const statement of SECTIONS_SQL.split(';').map(squash).filter(Boolean)) {
    assert.ok(schema.includes(statement), `schema.sql has: ${statement}`);
  }
});

test('a database that already has sections is left alone', async (t) => {
  if (!admin) return t.skip(`Postgres unavailable at ${DATABASE_URL}`);
  assert.equal(await ensureSectionsSchema(admin), false);
});

test('an old database gets the sections schema once, even with two projectors starting together', async (t) => {
  if (!admin) return t.skip(`Postgres unavailable at ${DATABASE_URL}`);
  const pool = await oldDatabase();
  try {
    await pool.query(`INSERT INTO events (id, name, venue, starts_at) VALUES ('evt-old', 'Old', 'Hall', now())`);
    await pool.query(`INSERT INTO tickets (event_id, seat_label, status) VALUES ('evt-old', 'A1', 'AVAILABLE'), ('evt-old', 'A2', 'SOLD')`);
    await assert.rejects(countSeats(pool, 'evt-old'), /section_id|sections/, 'before: the recount fails, as Juilee found');

    const results = await Promise.all([ensureSectionsSchema(pool), ensureSectionsSchema(pool)]);
    assert.deepEqual(results.sort(), [false, true], 'one copy adds the schema, the other sees it done');
    assert.equal(await ensureSectionsSchema(pool), false, 'a restart changes nothing');

    assert.deepEqual(await countSeats(pool, 'evt-old'), { available: 1, held: 0, sold: 1, sections: [] },
      'existing seats keep their counts and have no section');

    const writes = [];
    const redis = { hset: async (...args) => writes.push(args), set: async () => {} };
    assert.equal(await initializeReadModel(pool, redis), 1, 'start-up succeeds on the upgraded database');
    assert.deepEqual(writes, [['{evt:evt-old}:avail', 'available', 1, 'held', 0, 'sold', 1, 'sections', '[]']]);
  } finally {
    await pool.dispose();
  }
});
