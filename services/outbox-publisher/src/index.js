import { startWithCleanup, env, log, createPool, createProducer } from '@flashgate/common';
import { buildApp } from './app.js';
import { survivePostgresDrops } from './publisher.js';

const SERVICE = 'outbox-publisher';
const PORT = Number(env('PORT', '3009'));

const pool = survivePostgresDrops(createPool(), (err) => // DATABASE_URL, PG_POOL_MAX
  log(SERVICE, 'error', 'postgres connection dropped', { message: err.message }));
const producer = await createProducer(SERVICE); // KAFKA_BROKERS

const { app, loop } = buildApp({
  pool,
  producer,
  batchSize: Number(env('OUTBOX_BATCH_SIZE', '100')),
  pollIntervalMs: Number(env('OUTBOX_POLL_MS', '200')),
});

loop.start();
// On SIGTERM: finish the batch in flight (so it is marked, not resent), then close Kafka and Postgres.
startWithCleanup(app, SERVICE, PORT, async () => {
  await loop.stop();
  await producer.disconnect();
  await pool.end();
});
