import { createApp, log } from '@flashgate/common';
import { publishBatch } from './publisher.js';

const SERVICE = 'outbox-publisher';

/**
 * Build the HTTP app (healthz + metrics) and the publish loop. Separate from index.js so tests can inject
 * a pool and producer.
 */
export function buildApp({ pool, producer, batchSize = 100, pollIntervalMs = 200, errorBackoffMs = 1000, topics }) {
  const { app, registry, client } = createApp(SERVICE);

  const published = new client.Counter({
    name: 'outbox_published_total',
    help: 'Outbox rows published to Kafka, by topic',
    labelNames: ['topic'],
    registers: [registry],
  });
  const failures = new client.Counter({
    name: 'outbox_publish_errors_total',
    help: 'Publish batches that failed and were rolled back',
    registers: [registry],
  });
  const setAside = new client.Counter({
    name: 'outbox_failed_rows_total',
    help: 'Outbox rows set aside because they can never be published (unknown topic, bad payload), by topic',
    labelNames: ['topic'],
    registers: [registry],
  });
  // Read from the table on every scrape, so it is right after a restart (the counter above starts at 0 again).
  new client.Gauge({
    name: 'outbox_failed_rows',
    help: 'Outbox rows currently set aside (failed_at set), waiting for someone to fix them',
    registers: [registry],
    async collect() {
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM outbox WHERE failed_at IS NOT NULL');
      this.set(rows[0].n);
    },
  });
  new client.Gauge({
    name: 'outbox_unpublished_rows',
    help: 'Outbox rows waiting to be published (backlog; set-aside rows excluded)',
    registers: [registry],
    async collect() {
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL AND failed_at IS NULL');
      this.set(rows[0].n);
    },
  });
  new client.Gauge({
    name: 'outbox_lag_seconds',
    help: 'Age of the oldest unpublished outbox row (0 when caught up)',
    registers: [registry],
    async collect() {
      const { rows } = await pool.query(
        'SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(created_at)), 0)::float AS s FROM outbox WHERE published_at IS NULL AND failed_at IS NULL',
      );
      this.set(rows[0].s);
    },
  });

  let running = false;
  let timer;
  let inFlight = Promise.resolve();

  async function tick() {
    let delay = pollIntervalMs;
    try {
      const result = await publishBatch(pool, producer, { batchSize, topics });
      for (const row of result.published) published.inc({ topic: row.topic });
      for (const row of result.failed) {
        setAside.inc({ topic: row.topic });
        log(SERVICE, 'error', 'outbox row set aside', { id: row.id, topic: row.topic, error: row.last_error });
      }
      if (result.published.length + result.failed.length === batchSize) delay = 0;
    } catch (err) {
      failures.inc();
      log(SERVICE, 'error', 'publish batch failed, will retry', { message: err.message });
      delay = errorBackoffMs;
    }
    if (running) timer = setTimeout(() => { inFlight = tick(); }, delay);
  }

  const loop = {
    start() {
      if (running) return;
      running = true;
      inFlight = tick();
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      await inFlight;
    },
  };

  return { app, loop, registry };
}
