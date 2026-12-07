import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { createPool, DEFAULT_DATABASE_URL } from '@flashgate/common';

export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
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
 * Returns a pool with the v1 schema loaded, or null if Postgres isn't reachable (tests then skip instead of
 * failing). A schema error still fails loudly. Test files run in parallel, so the load takes an advisory lock.
 */
export async function tryConnect({ max = 5 } = {}) {
  const pool = createPool({ connectionString: DATABASE_URL, max, connectionTimeoutMillis: 2000 });
  pool.on('error', () => {});
  let client;
  try {
    client = await pool.connect();
  } catch {
    await pool.end();
    return null;
  }
  try {
    await loadSchema(client);
  } catch (err) {
    // Close the pool, or the test file's process never exits and node --test hangs instead of failing.
    client.release();
    await pool.end();
    throw err;
  }
  client.release();
  return pool;
}

/** A fresh event with `tickets` AVAILABLE seats, so tests never touch each other or the demo seed. */
export async function seedEvent(pool, tickets) {
  const eventId = `evt-test-${randomBytes(4).toString('hex')}`;
  await pool.query(
    `INSERT INTO events (id, name, venue, starts_at) VALUES ($1, 'Test event', 'Test venue', now() + interval '1 day')`,
    [eventId],
  );
  await pool.query(
    `INSERT INTO tickets (event_id, seat_label) SELECT $1, 'GA-' || g FROM generate_series(1, $2::int) g`,
    [eventId, tickets],
  );
  return eventId;
}

export async function cleanup(pool, eventId) {
  await pool.query('DELETE FROM outbox WHERE key IN (SELECT id::text FROM holds WHERE event_id = $1)', [eventId]);
  await pool.query('DELETE FROM bookings WHERE hold_id IN (SELECT id FROM holds WHERE event_id = $1)', [eventId]);
  await pool.query('DELETE FROM tickets WHERE event_id = $1', [eventId]);
  await pool.query('DELETE FROM holds WHERE event_id = $1', [eventId]);
  await pool.query('DELETE FROM events WHERE id = $1', [eventId]);
}

/** Ticket counts by status, e.g. { AVAILABLE: 0, HELD: 500, SOLD: 0 }. */
export async function ticketCounts(pool, eventId) {
  const { rows } = await pool.query('SELECT status, count(*)::int AS n FROM tickets WHERE event_id = $1 GROUP BY status', [eventId]);
  const counts = { AVAILABLE: 0, HELD: 0, SOLD: 0 };
  for (const r of rows) counts[r.status] = r.n;
  return counts;
}

/** Start `app` on a random port; returns { base, close }. */
export function listen(app) {
  const server = app.listen(0);
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// Keep-alive sockets, at most 64 per replica. All 1000 requests are still in flight at once (they queue on
// the agent, like behind a proxy), but 1000 simultaneous connects would overflow Windows' accept backlog (~200).
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

export function post(base, path, body) {
  const data = JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, {
      method: 'POST',
      agent,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

export const closeAgent = () => agent.destroy();
