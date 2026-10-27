import { createApp, log } from '@flashgate/common';
import { WaitingRoomQueue, BadInput } from './queue.js';

const SERVICE = 'ingress';

/**
 * Build the ingress HTTP app. Separate from index.js so tests can inject a Redis client.
 * @param {{ redis: import('ioredis').Redis, streamIntervalMs?: number, defaultAdmitRate?: number }} deps
 */
export function buildApp({ redis, streamIntervalMs = 1000, defaultAdmitRate = 10 }) {
  const { app, registry, client } = createApp(SERVICE);
  const queue = new WaitingRoomQueue(redis, { defaultAdmitRate });
  const seenEvents = new Set();

  const joins = new client.Counter({
    name: 'queue_joins_total',
    help: 'Join requests by outcome',
    labelNames: ['outcome'],
    registers: [registry],
  });
  new client.Gauge({
    name: 'queue_depth',
    help: 'Users currently waiting, per event',
    labelNames: ['event'],
    registers: [registry],
    async collect() {
      this.reset();
      for (const event of seenEvents) this.set({ event }, await queue.depth(event));
    },
  });

  const handle = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof BadInput) return res.status(400).json({ error: 'bad_request', message: err.message });
      log(SERVICE, 'error', 'unhandled', { message: err.message });
      if (!res.headersSent) res.status(500).json({ error: 'internal_error' });
    }
  };

  app.post('/queue/join', handle(async (req, res) => {
    const { eventId, userId } = req.body ?? {};
    const result = await queue.join(eventId, userId);
    seenEvents.add(eventId);
    joins.inc({ outcome: result.alreadyJoined ? 'duplicate' : 'created' });
    res.json({ queueToken: result.queueToken, position: result.position, state: result.state });
  }));

  app.get('/queue/status', handle(async (req, res) => {
    res.json(await queue.status(req.query.token));
  }));

  // Server-Sent Events: same payload as /queue/status, pushed until the user is admitted or expires.
  app.get('/queue/stream', handle(async (req, res) => {
    const token = req.query.token;
    await queue.status(token); // validate before opening the stream (throws BadInput -> 400)

    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();

    let closed = false;
    let timer;
    req.on('close', () => { closed = true; clearTimeout(timer); });

    const tick = async () => {
      if (closed) return;
      try {
        const status = await queue.status(token);
        res.write(`data: ${JSON.stringify(status)}\n\n`);
        if (status.state !== 'WAITING') return res.end();
      } catch (err) {
        log(SERVICE, 'error', 'stream tick failed', { message: err.message });
        return res.end();
      }
      timer = setTimeout(tick, streamIntervalMs);
    };
    tick();
  }));

  return { app, queue };
}
