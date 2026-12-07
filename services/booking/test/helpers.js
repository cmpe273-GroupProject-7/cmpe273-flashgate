import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { createPool, DEFAULT_DATABASE_URL } from '@flashgate/common';
import { buildApp } from '../src/app.js';
import { buildApp as buildInventory } from '../../inventory/src/app.js';

export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
export const REDIS_URL = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://localhost:6379';
const SCHEMA = readFileSync(new URL('../../../contracts/db/schema.sql', import.meta.url), 'utf8');

/**
 * Run schema.sql under the advisory lock all test helpers share. That lock keeps schema loads from overlapping, but
 * other test files are reserving and releasing seats meanwhile, and the script's ALTER / CREATE INDEX statements lock
 * tables one by one in one transaction. Locked in another order by a test, that is a deadlock, and Postgres then kills
 * one side: the test's query fails, or the load does (CI on PR #171 hung after that). So the load gives way instead:
 * a short lock_timeout (well under deadlock_timeout, 1s) makes it roll back, freeing what it holds, and try again.
 * The script is idempotent, so retrying is safe.
 */
async function loadSchema(client) {
  await client.query('SELECT pg_advisory_lock(273001)');
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '100ms'");
        await client.query(SCHEMA);
        await client.query('COMMIT');
        return;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        // 55P03 lock_not_available (our timeout), 40P01 deadlock: someone else was in the way; let them finish.
        if (!['55P03', '40P01'].includes(err.code) || attempt >= 100) throw err;
        await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 80));
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(273001)').catch(() => {});
  }
}

/**
 * Returns { pool, redis } with the schema loaded, or null if Postgres or Redis isn't reachable (tests then skip
 * instead of failing). Test files run in parallel, so the schema load takes the same advisory lock as inventory's.
 */
export async function tryConnect() {
  const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
  redis.on('error', () => {});
  const pool = createPool({ connectionString: DATABASE_URL, max: 10, connectionTimeoutMillis: 2000 });
  pool.on('error', () => {});
  let client;
  try {
    await redis.connect();
    await redis.ping();
    client = await pool.connect();
  } catch {
    redis.disconnect();
    await pool.end();
    return null;
  }
  try {
    await loadSchema(client);
  } catch (err) {
    // Close what is open, or the test file's process never exits and node --test hangs instead of failing.
    client.release();
    redis.disconnect();
    await pool.end();
    throw err;
  }
  client.release();
  return { pool, redis };
}

/** A fresh event with `tickets` seats at `priceCents`; `tag` keeps user ids and Redis keys unique per test. */
export async function seedEvent(pool, { tickets = 10, priceCents = 5000 } = {}) {
  const tag = randomBytes(4).toString('hex');
  const eventId = `evt-test-${tag}`;
  await pool.query(
    `INSERT INTO events (id, name, venue, starts_at, price_cents) VALUES ($1, 'Test event', 'Test venue', now() + interval '1 day', $2)`,
    [eventId, priceCents],
  );
  await pool.query(
    `INSERT INTO tickets (event_id, seat_label) SELECT $1, 'GA-' || g FROM generate_series(1, $2::int) g`,
    [eventId, tickets],
  );
  return { eventId, tag, user: (name) => `${name}-${tag}` };
}

export async function cleanup({ pool, redis }, { eventId, tag }) {
  await pool.query('DELETE FROM outbox WHERE key IN (SELECT id::text FROM holds WHERE event_id = $1)', [eventId]);
  await pool.query('DELETE FROM bookings WHERE hold_id IN (SELECT id FROM holds WHERE event_id = $1)', [eventId]);
  await pool.query('DELETE FROM tickets WHERE event_id = $1', [eventId]);
  await pool.query('DELETE FROM holds WHERE event_id = $1', [eventId]);
  await pool.query('DELETE FROM events WHERE id = $1', [eventId]);
  const keys = await redis.keys(`idem:reserve:*-${tag}:*`);
  if (keys.length) await redis.del(...keys);
}

/** Outbox rows for one hold, oldest first. */
export async function outboxFor(pool, holdId) {
  const { rows } = await pool.query('SELECT event_id, topic, key, payload FROM outbox WHERE key = $1 ORDER BY id', [holdId]);
  return rows;
}

/** Start `app` on a random port; returns { base, close }. */
export function listen(app) {
  const server = app.listen(0);
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** A real inventory service plus booking pointed at it. `inventoryUrl` overrides it (e.g. a dead port). */
export function startStack({ pool, redis }, { inventoryUrl, holdTtlSeconds = 300 } = {}) {
  const inventory = listen(buildInventory({ pool }).app);
  const booking = listen(buildApp({ pool, redis, inventoryUrl: inventoryUrl ?? inventory.base, holdTtlSeconds, inventoryTimeoutMs: 2000 }).app);
  return {
    inventory,
    booking,
    close: async () => { await booking.close(); await inventory.close(); },
  };
}

export async function call(base, method, path, { body, key, userId, headers: extra = {} } = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra };
  if (key) headers['Idempotency-Key'] = key;
  if (userId) headers['X-User-Id'] = userId; // what the gateway adds for a signed-in user
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

export const reserve = (base, body, key) => call(base, 'POST', '/bookings/reserve', { body, key });
export const pay = (base, holdId, body, key, userId) => call(base, 'POST', `/bookings/${holdId}/pay`, { body, key, userId });
