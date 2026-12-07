// refreshEvent (#169): an event created after startup gets its seat counts and joins events:list, without
// recounting the other events. Needs Postgres and Redis; skips when either is not reachable.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Redis } from 'ioredis';
import { createPool, DEFAULT_DATABASE_URL } from '@flashgate/common';
import { refreshEvent } from '../src/bootstrap.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
const REDIS_URL = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://localhost:6379';
const SCHEMA = readFileSync(new URL('../../../contracts/db/schema.sql', import.meta.url), 'utf8');

let pool = null;
let redis = null;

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
  const r = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
  r.on('error', () => {});
  try {
    await r.connect();
    redis = r;
    pool = candidate;
  } catch {
    r.disconnect();
    await candidate.end();
  }
});

after(async () => {
  await redis?.quit();
  await pool?.end();
});

test('refreshEvent writes the new event counts and lists it; unknown ids return null', async (t) => {
  if (!pool) return t.skip('Postgres or Redis not reachable');
  const id = `evt-test-refresh-${randomBytes(4).toString('hex')}`;
  const savedList = await redis.get('events:list');
  try {
    await pool.query(`INSERT INTO events (id, name, venue, starts_at) VALUES ($1, 'Refresh', 'Hall', now() + interval '1 day')`, [id]);
    await pool.query(`INSERT INTO tickets (event_id, seat_label) SELECT $1, 'GA-' || g FROM generate_series(1, 7) g`, [id]);

    const n = await refreshEvent(pool, redis, id);
    assert.ok(n >= 1);
    const listed = JSON.parse(await redis.get('events:list')).events;
    assert.ok(listed.some((e) => e.id === id && e.name === 'Refresh'));
    const avail = await redis.hgetall(`{evt:${id}}:avail`);
    assert.deepEqual([avail.available, avail.held, avail.sold], ['7', '0', '0']);

    assert.equal(await refreshEvent(pool, redis, 'evt-does-not-exist'), null);
  } finally {
    await pool.query('DELETE FROM tickets WHERE event_id = $1', [id]);
    await pool.query('DELETE FROM events WHERE id = $1', [id]);
    await redis.del(`{evt:${id}}:avail`);
    if (savedList === null) await redis.del('events:list'); else await redis.set('events:list', savedList);
  }
});
