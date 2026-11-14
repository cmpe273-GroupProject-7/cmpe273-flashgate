import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { createPool } from '@flashgate/common';
import { survivePostgresDrops } from '../src/payments.js';

export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL
  ?? 'postgres://flashgate:flashgate@localhost:5432/flashgate';

const SCHEMA_SQL = readFileSync(new URL('../../../contracts/db/schema.sql', import.meta.url), 'utf8');
// Same advisory lock as the inventory and outbox tests, so parallel test runs never apply the schema at once.
const SCHEMA_LOCK = 273001;

/**
 * A pool whose `payments` and `outbox` are private copies in a throwaway schema, so tests never touch real rows.
 * Loads contracts/db/schema.sql first (works on an empty database, like CI). Returns null if Postgres isn't reachable.
 */
export async function tryIsolatedPool() {
  const schema = `test_payment_${randomBytes(4).toString('hex')}`;
  const admin = createPool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 1000, max: 1 });
  let client;
  try {
    client = await admin.connect();
  } catch {
    await admin.end();
    return null;
  }
  try {
    await client.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK]);
    await client.query(SCHEMA_SQL);
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`CREATE TABLE ${schema}.payments (LIKE public.payments INCLUDING ALL)`);
    await client.query(`CREATE TABLE ${schema}.outbox (LIKE public.outbox INCLUDING ALL)`);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK]).catch(() => {});
    client.release();
  }
  const pool = survivePostgresDrops(createPool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}`, application_name: schema }));
  pool.dispose = async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  };
  return pool;
}

/** A valid POST /payments body; override any field. Deadline defaults to 60s from now. */
export function paymentBody(overrides = {}) {
  return {
    holdId: randomUUID(),
    userId: 'alice',
    amountCents: 10000,
    paymentMethod: 'tok_visa',
    idempotencyKey: `key-${randomUUID()}`,
    deadline: new Date(Date.now() + 60000).toISOString(),
    ...overrides,
  };
}

export async function outboxRows(pool) {
  const { rows } = await pool.query('SELECT event_id, topic, key, payload, created_at FROM outbox ORDER BY id');
  return rows;
}

export async function paymentRow(pool, holdId) {
  const { rows: [row] } = await pool.query('SELECT * FROM payments WHERE hold_id = $1', [holdId]);
  return row;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run processDue-like `fn` until `check()` is truthy or `ms` passes. */
export async function until(check, ms = 5000, step = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(step);
  }
}

/**
 * A pool wrapper whose transactions fail at the Nth outbox insert, like a crash halfway through a batch.
 * The real transaction rolls back exactly as it would if the process died.
 */
export function failOnOutboxInsert(pool, n = 1) {
  let seen = 0;
  return {
    query: (...a) => pool.query(...a),
    async connect() {
      const client = await pool.connect();
      return new Proxy(client, {
        get(target, prop) {
          if (prop !== 'query') return Reflect.get(target, prop);
          return (sql, ...rest) => {
            if (typeof sql === 'string' && sql.startsWith('INSERT INTO outbox') && ++seen === n) {
              return Promise.reject(new Error('simulated crash mid-batch'));
            }
            return target.query(sql, ...rest);
          };
        },
      });
    },
  };
}
