import pg from 'pg';

/**
 * Postgres helpers shared by booking, inventory, saga, payment and the outbox publisher (X4).
 *
 *   const pool = createPool();                       // DATABASE_URL, PG_POOL_MAX
 *   const hold = await withTransaction(pool, async (tx) => { ...tx.query(...) });
 */

export const DEFAULT_DATABASE_URL = 'postgres://flashgate:flashgate@localhost:5432/flashgate';

/**
 * A pg.Pool configured from env. `connectionTimeoutMillis` makes an exhausted pool fail fast
 * (shows up in db_query_errors_total) instead of queueing requests forever during a flash sale.
 * @param {import('pg').PoolConfig} [opts]
 */
export function createPool({
  connectionString = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
  max = Number(process.env.PG_POOL_MAX ?? 10),
  connectionTimeoutMillis = Number(process.env.PG_CONNECT_TIMEOUT_MS ?? 5000),
  ...rest
} = {}) {
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis, ...rest });
  // An idle client losing its connection must not crash the process; the pool replaces it.
  pool.on('error', (err) => {
    console.log(JSON.stringify({ ts: new Date().toISOString(), service: 'pg-pool', level: 'error', msg: 'idle client error', message: err.message }));
  });
  return pool;
}

/**
 * Run `fn(client)` inside BEGIN ... COMMIT on one pooled connection. Any throw rolls back and is rethrown.
 * A connection whose ROLLBACK fails is destroyed rather than returned to the pool.
 * With `retries`, a transaction Postgres aborts as a deadlock victim (40P01) or serialization failure (40001) is run
 * again from the start, up to that many more times. Only use it when `fn` touches nothing but the database.
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @param {{ retries?: number }} [opts]
 * @returns {Promise<T>}
 */
export async function withTransaction(pool, fn, { retries = 0 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runTransaction(pool, fn);
    } catch (err) {
      if (attempt >= retries || !RETRYABLE.has(err?.code)) throw err;
      // Small random pause so the two sides of a deadlock don't collide again straight away.
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 40 * (attempt + 1)));
    }
  }
}

// Postgres aborted the transaction to break a deadlock or a serialization conflict; running it again is safe.
const RETRYABLE = new Set(['40P01', '40001']);

async function runTransaction(pool, fn) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }
    throw err;
  } finally {
    client.release(broken);
  }
}
