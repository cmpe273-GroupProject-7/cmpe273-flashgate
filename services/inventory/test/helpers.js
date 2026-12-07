import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { createPool, DEFAULT_DATABASE_URL } from '@flashgate/common';

export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
const SCHEMA = readFileSync(new URL('../../../contracts/db/schema.sql', import.meta.url), 'utf8');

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
    await client.query('SELECT pg_advisory_lock(273001)');
    await loadSchema(client);
  } finally {
    await client.query('SELECT pg_advisory_unlock(273001)').catch(() => {});
    client.release();
  }
  return pool;
}

/**
 * Load the schema while another test file may be writing. Its CREATE INDEX statements lock tickets before holds, but
 * every inventory and booking transaction locks holds first, so loading it as-is can deadlock with them. Taking holds
 * first, in a mode that waits for every transaction using it, puts the load in the same order: a writer it waits for
 * never waits on it. Writers queue for the few milliseconds the load takes. A deadlock that still happens (another
 * service's tests, say) aborts the whole load, which then runs again.
 * @param {import('pg').PoolClient} client
 */
export async function loadSchema(client, schema = SCHEMA, attempts = 5) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await client.query('BEGIN');
      const { rows: [{ present }] } = await client.query("SELECT to_regclass('holds') IS NOT NULL AS present");
      if (present) await client.query('LOCK TABLE holds IN EXCLUSIVE MODE');
      await client.query(schema);
      await client.query('COMMIT');
      return;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.code !== '40P01' || attempt >= attempts) throw err;
    }
  }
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

/**
 * Delete an event and everything under it. expireBatch in another test file expires holds of every event, so it can
 * lock this event's holds and tickets in the other order and deadlock with a delete here; the deletes are safe to
 * repeat, so a deadlock victim is retried.
 */
export async function cleanup(pool, eventId, attempts = 5) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await pool.query('DELETE FROM outbox WHERE key IN (SELECT id::text FROM holds WHERE event_id = $1)', [eventId]);
      await pool.query('DELETE FROM bookings WHERE hold_id IN (SELECT id FROM holds WHERE event_id = $1)', [eventId]);
      await pool.query('DELETE FROM tickets WHERE event_id = $1', [eventId]);
      await pool.query('DELETE FROM holds WHERE event_id = $1', [eventId]);
      await pool.query('DELETE FROM events WHERE id = $1', [eventId]);
      return;
    } catch (err) {
      if (err.code !== '40P01' || attempt >= attempts) throw err;
    }
  }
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
