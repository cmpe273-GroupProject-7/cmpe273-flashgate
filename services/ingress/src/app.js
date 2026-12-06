import { createApp, log, sessionFromRequest, DEFAULT_SESSION_SECRET } from '@flashgate/common';
import { WaitingRoomQueue, BadInput, isValidId } from './queue.js';

const SERVICE = 'ingress';

/**
 * Build the ingress HTTP app. Separate from index.js so tests can inject a Redis client.
 * `sessionSecret` and `authRequired` follow contracts/session.md (#77): a signed-in user joins as themselves.
 * `eventCheck`: only real events can be joined (#117). The list of events comes from `events:list` in Redis
 * (written by the projector from Postgres), cached for `eventListCacheMs` so a crowd of joins costs no extra Redis
 * calls. If the list is missing (projector not started), joins are allowed: a read-model outage must not stop a sale.
 * @param {{ redis: import('ioredis').Redis, streamIntervalMs?: number, defaultAdmitRate?: number,
 *           sessionSecret?: string, authRequired?: boolean, eventCheck?: boolean, eventListCacheMs?: number }} deps
 */
export function buildApp({
  redis, streamIntervalMs = 1000, defaultAdmitRate = 10, sessionSecret = DEFAULT_SESSION_SECRET, authRequired = false,
  eventCheck = false, eventListCacheMs = 5000, eventListKey = 'events:list', now = () => Date.now(),
}) {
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

  // Known event ids, refreshed at most every eventListCacheMs. null = no list available (allow, see above).
  let known = { at: -Infinity, ids: null };
  let warnedAt = -Infinity;
  async function knownEvents() {
    if (now() - known.at < eventListCacheMs) return known.ids;
    let ids = null;
    try {
      const raw = await redis.get(eventListKey);
      if (raw) ids = new Set((JSON.parse(raw).events ?? []).map((e) => e.id));
    } catch { ids = null; }
    known = { at: now(), ids };
    if (!ids && now() - warnedAt > 60000) {
      warnedAt = now();
      log(SERVICE, 'warn', 'events:list missing, joins are not checked against known events');
    }
    return ids;
  }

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
    // The signed-in user, not a name typed into the page, is who waits in line: the admission token is bound to
    // this id, and the gateway only accepts it from the same signed-in user.
    const session = sessionFromRequest(req, { secret: sessionSecret });
    if (!session && authRequired) {
      joins.inc({ outcome: 'sign_in_required' });
      return res.status(401).json({ error: 'sign_in_required', message: 'sign in first' });
    }
    const { eventId } = req.body ?? {};
    const userId = session ? session.sub : req.body?.userId;
    if (eventCheck && isValidId(eventId)) {
      const ids = await knownEvents();
      if (ids && !ids.has(eventId)) {
        joins.inc({ outcome: 'unknown_event' });
        return res.status(404).json({ error: 'unknown_event', message: `no event ${eventId}` });
      }
    }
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
