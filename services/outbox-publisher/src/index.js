import { startWithCleanup, env, log, createPool, createKafka, createProducer, ensureTopics } from '@flashgate/common';
import { buildApp } from './app.js';
import { survivePostgresDrops, TOPICS } from './publisher.js';

const SERVICE = 'outbox-publisher';
const PORT = Number(env('PORT', '3009'));

const pool = survivePostgresDrops(createPool(), (err) => // DATABASE_URL, PG_POOL_MAX
  log(SERVICE, 'error', 'postgres connection dropped', { message: err.message }));
const kafka = createKafka(SERVICE); // KAFKA_BROKERS
// Create the event topics with KAFKA_TOPIC_PARTITIONS (3) partitions before the first send; otherwise Kafka's
// auto-create would make them with 1 if the publisher starts before the consumers.
await ensureTopics(kafka, [...TOPICS].map((topic) => ({ topic })));
const producer = await createProducer(SERVICE, { kafka });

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
