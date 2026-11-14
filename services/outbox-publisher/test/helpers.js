import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createKafka, createPool } from '@flashgate/common';
import { survivePostgresDrops } from '../src/publisher.js';

export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL
  ?? 'postgres://flashgate:flashgate@localhost:5432/flashgate';
export const KAFKA_BROKERS = process.env.TEST_KAFKA_BROKERS ?? process.env.KAFKA_BROKERS ?? 'localhost:29092';

const SCHEMA_SQL = readFileSync(new URL('../../../contracts/db/schema.sql', import.meta.url), 'utf8');
// Same advisory lock as the inventory tests, so parallel test runs never apply the schema at the same time.
const SCHEMA_LOCK = 273001;

/**
 * A pool whose `outbox` is a private copy in a throwaway schema, so tests never publish or mark real rows.
 * Loads contracts/db/schema.sql first, so it works on an empty database (CI) and on an old one.
 * Returns null if Postgres isn't reachable (tests then skip instead of failing).
 */
export async function tryIsolatedPool() {
  const schema = `test_outbox_${randomBytes(4).toString('hex')}`;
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
    await client.query(`CREATE TABLE ${schema}.outbox (LIKE public.outbox INCLUDING ALL)`);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK]).catch(() => {});
    client.release();
  }
  // application_name lets a test find (and kill) only this pool's connections, never another test's.
  // Same protection as src/index.js, so the crash tests exercise what production runs.
  const pool = survivePostgresDrops(createPool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}`, application_name: schema }));
  pool.appName = schema;
  pool.dispose = async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  };
  return pool;
}

/** A kafkajs client, or null if the broker isn't reachable. */
export async function tryKafka() {
  const admin = createKafka('outbox-test-probe', { brokers: KAFKA_BROKERS, retry: { retries: 0 }, connectionTimeout: 1000, logLevel: 0 }).admin();
  try {
    await admin.connect();
    await admin.listTopics();
    return createKafka('outbox-test', { brokers: KAFKA_BROKERS });
  } catch {
    return null;
  } finally {
    await admin.disconnect().catch(() => {});
  }
}

export async function insertRow(pool, { topic = 'booking-created', key, payload = { holdId: key } }) {
  const { rows } = await pool.query(
    'INSERT INTO outbox (event_id, topic, key, payload) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id, event_id',
    [topic, key, JSON.stringify(payload)],
  );
  return rows[0];
}

/** Rows still waiting to be published (set-aside rows are not waiting). */
export async function unpublishedIds(pool) {
  const { rows } = await pool.query('SELECT id FROM outbox WHERE published_at IS NULL AND failed_at IS NULL ORDER BY id');
  return rows.map((r) => r.id);
}

/** Rows the publisher set aside, with the reason. */
export async function failedRows(pool) {
  const { rows } = await pool.query('SELECT id, last_error FROM outbox WHERE failed_at IS NOT NULL ORDER BY id');
  return rows;
}

/**
 * Simulates the publisher crashing mid-batch: kills this pool's connection that is inside a transaction,
 * so Postgres rolls it back exactly as if the process had died.
 */
export async function killOpenTransaction(pool) {
  const admin = createPool({ connectionString: DATABASE_URL, max: 1 });
  try {
    const { rows } = await admin.query(
      `SELECT pg_terminate_backend(pid) AS killed FROM pg_stat_activity
       WHERE application_name = $1 AND state LIKE 'idle in transaction%'`,
      [pool.appName],
    );
    return rows.length;
  } finally {
    await admin.end();
  }
}

/** In-memory stand-in for the Kafka producer. */
export function fakeProducer({ fail = false } = {}) {
  const sent = [];
  return {
    sent,
    async publish(items) {
      if (fail) throw new Error('broker unavailable');
      sent.push(...items);
    },
  };
}
