import { Redis } from 'ioredis';
import {
  createApp,
  createPool,
  env,
  log,
  startIdempotentConsumer,
  startWithCleanup,
} from '@flashgate/common';
import { applyBookingEvent } from './projector.js';
import { initializeReadModel, refreshEvent } from './bootstrap.js';
import { ensureSectionsSchema } from './schema.js';

const SERVICE = 'projector';
const PORT = Number(env('PORT', '3011'));

const TOPICS = [
  'booking-created',
  'booking-confirmed',
  'inventory-released',
];

async function main() {
  const redis = new Redis(env('REDIS_URL', 'redis://localhost:6379'));
  const pool = createPool();
  const { app, registry } = createApp(SERVICE);

  let consumer;

  try {
    await redis.ping();
    await pool.query('SELECT 1');

    if (await ensureSectionsSchema(pool)) {
      log(SERVICE, 'info', 'added the sections table and tickets.section_id (#134)');
    }

    const eventCount = await initializeReadModel(pool, redis);
    log(SERVICE, 'info', 'read model initialized', { eventCount });

    // Internal only (not routed by the edge proxy): the gateway calls this after an admin creates an event (#169),
    // so the new event is listed and joinable without restarting the projector.
    app.post('/read-model/events/:eventId/refresh', async (req, res) => {
      try {
        const eventCount = await refreshEvent(pool, redis, req.params.eventId);
        if (eventCount === null) return res.status(404).json({ error: 'event_not_found' });
        log(SERVICE, 'info', 'event added to read model', { eventId: req.params.eventId, eventCount });
        res.json({ eventId: req.params.eventId, eventCount });
      } catch (err) {
        log(SERVICE, 'error', 'refresh failed', { message: err.message });
        res.status(500).json({ error: 'internal_error' });
      }
    });

    consumer = await startIdempotentConsumer({
      groupId: SERVICE,
      topics: TOPICS,
      pool,
      registry,
      dedupe: false,
      handler: async ({ event }) => {
        const result = await applyBookingEvent(redis, event, { pool });
        log(SERVICE, 'info', 'event processed', {
          type: event.type,
          eventId: event.eventId,
          result,
        });
      },
    });

    startWithCleanup(app, SERVICE, PORT, async () => {
      await consumer.stop();
      await redis.quit();
      await pool.end();
    });
  } catch (error) {
    log(SERVICE, 'error', 'startup failed', {
      message: error.message,
    });
    if (consumer) await consumer.stop();
    redis.disconnect();
    await pool.end();
    process.exitCode = 1;
  }
}

main();
