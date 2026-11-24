import { startWithCleanup, startIdempotentConsumer, env, log, createPool } from '@flashgate/common';
import { buildApp } from './app.js';
import { handleEvent, readConfig, survivePostgresDrops, TOPICS } from './saga.js';

const SERVICE = 'saga';
const PORT = Number(env('PORT', '3006'));

// SAGA_PAYMENT_TIMEOUT_MS, SAGA_LEASE_MS, SAGA_RETRY_BASE_MS, SAGA_RETRY_CAP_MS, SAGA_HTTP_TIMEOUT_MS
const config = readConfig();
const pool = survivePostgresDrops(createPool(), (err) => // DATABASE_URL, PG_POOL_MAX
  log(SERVICE, 'error', 'postgres connection dropped', { message: err.message }));

const { app, loop, registry } = buildApp({
  pool,
  config,
  paymentUrl: env('PAYMENT_URL', 'http://payment:3007'),
  inventoryUrl: env('INVENTORY_URL', 'http://inventory:3005'),
  pollIntervalMs: Number(env('SAGA_POLL_MS', '200')),
});

log(SERVICE, 'info', 'config', config);
// Kafka -> handleEvent, deduplicated in processed_events, retries + DLQ (S2). KAFKA_BROKERS.
const consumer = await startIdempotentConsumer({
  groupId: SERVICE,
  topics: TOPICS,
  pool,
  registry,
  handler: ({ event, tx }) => handleEvent(tx, event, (level, msg, extra) => log(SERVICE, level, msg, extra)),
});
loop.start();

// On SIGTERM: finish the message and the worker pass in flight, then close Kafka and Postgres.
startWithCleanup(app, SERVICE, PORT, async () => {
  await consumer.stop();
  await loop.stop();
  await pool.end();
});
