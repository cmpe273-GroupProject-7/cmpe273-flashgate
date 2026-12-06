import { startWithCleanup, startIdempotentConsumer, env, log, createPool } from '@flashgate/common';
import { buildApp } from './app.js';
import { handleEvent, readConfig, survivePostgresDrops, ensureAdmissionColumns, TOPICS, RESULTS } from './saga.js';

const SERVICE = 'saga';
const PORT = Number(env('PORT', '3006'));

// SAGA_PAYMENT_TIMEOUT_MS, SAGA_LEASE_MS, SAGA_RETRY_BASE_MS, SAGA_RETRY_CAP_MS, SAGA_HTTP_TIMEOUT_MS,
// SAGA_ADMISSION_RELEASE_MAX_AGE_MS
const config = readConfig();
const pool = survivePostgresDrops(createPool(), (err) => // DATABASE_URL, PG_POOL_MAX
  log(SERVICE, 'error', 'postgres connection dropped', { message: err.message }));

const { app, loop, registry, outcomes } = buildApp({
  pool,
  config,
  paymentUrl: env('PAYMENT_URL', 'http://payment:3007'),
  inventoryUrl: env('INVENTORY_URL', 'http://inventory:3005'),
  admissionUrl: env('ADMISSION_URL', 'http://admission:3002'),
  pollIntervalMs: Number(env('SAGA_POLL_MS', '200')),
});

log(SERVICE, 'info', 'config', config);
// Databases created before #117 lack the admission columns, and deploys do not re-run schema.sql.
if (await ensureAdmissionColumns(pool)) log(SERVICE, 'info', 'added the admission slot columns to saga_state');
// Kafka -> handleEvent, deduplicated in processed_events, retries + DLQ (S2). KAFKA_BROKERS.
const consumer = await startIdempotentConsumer({
  groupId: SERVICE,
  topics: TOPICS,
  pool,
  registry,
  handler: async ({ event, tx }) => {
    const result = await handleEvent(tx, event, (level, msg, extra) => log(SERVICE, level, msg, extra));
    // Holds released before any payment (expired, cancelled) finish here, not in the worker. Counted when handled;
    // if the transaction then fails, the retry counts it again (rare; the table stays right).
    if (result === RESULTS.RELEASED_EXPIRED || result === RESULTS.RELEASED_CANCELLED) outcomes.inc({ result });
    return result;
  },
});
loop.start();

// On SIGTERM: finish the message and the worker pass in flight, then close Kafka and Postgres.
startWithCleanup(app, SERVICE, PORT, async () => {
  await consumer.stop();
  await loop.stop();
  await pool.end();
});
