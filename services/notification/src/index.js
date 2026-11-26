import { createApp, startWithCleanup, startIdempotentConsumer, env, log, createPool } from '@flashgate/common';
import { createMetrics, handleEvent, TOPICS } from './notify.js';

const SERVICE = 'notification';
const PORT = Number(env('PORT', '3008'));

const { app, registry, client } = createApp(SERVICE);
const metrics = createMetrics(registry, client);

const pool = createPool(); // DATABASE_URL, PG_POOL_MAX
// A checked-out connection dropping (Postgres restart) must not crash the process; the query fails and is retried.
pool.on('connect', (c) => c.on('error', (err) => log(SERVICE, 'error', 'postgres connection dropped', { message: err.message })));

// Kafka -> handleEvent, deduplicated in processed_events, retries + DLQ (S2). KAFKA_BROKERS.
const consumer = await startIdempotentConsumer({
  groupId: SERVICE,
  topics: TOPICS,
  pool,
  registry,
  handler: ({ event, tx }) => handleEvent(tx, event, { metrics, log: (level, msg, extra) => log(SERVICE, level, msg, extra) }),
});

// On SIGTERM: finish the message in flight, then close Kafka and Postgres.
startWithCleanup(app, SERVICE, PORT, async () => {
  await consumer.stop();
  await pool.end();
});
