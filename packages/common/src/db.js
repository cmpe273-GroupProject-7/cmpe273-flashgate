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
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTransaction(pool, fn) {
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
