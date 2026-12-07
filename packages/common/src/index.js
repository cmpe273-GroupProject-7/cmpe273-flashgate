import express from 'express';
import client from 'prom-client';

/** Structured JSON logger: log('ingress', 'info', 'joined queue', { seq: 42 }) */
export function log(service, level, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service, level, msg, ...extra }));
}

/** Read an env var with an optional fallback; throws if neither exists. */
export function env(name, fallback) {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing required env var ${name}`);
  return v;
}

/**
 * Every service uses this so /healthz and /metrics (Prometheus) exist from day one.
 * Returns { app, registry, client } - add your routes to `app`, custom metrics to `registry`.
 */
export function createApp(serviceName) {
  const app = express();
  app.use(express.json());

  const registry = new client.Registry();
  registry.setDefaultLabels({ service: serviceName });
  client.collectDefaultMetrics({ register: registry });

  const httpDuration = new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request latency',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  });

  app.use((req, res, next) => {
    const end = httpDuration.startTimer();
    res.on('finish', () => {
      end({ method: req.method, route: req.route?.path ?? req.path, status: res.statusCode });
    });
    next();
  });

  app.get('/healthz', (_req, res) => res.json({ status: 'ok', service: serviceName }));
  app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', registry.contentType);
    res.end(await registry.metrics());
  });

  return { app, registry, client };
}

/** Start listening and log. Returns the http.Server. */
export function start(app, serviceName, port) {
  const server = app.listen(port, () => log(serviceName, 'info', 'listening', { port }));
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return server;
}

/**
 * DB metrics from contracts/metrics.md (admission's backpressure signal). booking + inventory use it:
 *   const db = createDbMetrics(registry);
 *   const rows = await db.track('hold', () => pool.query(...));
 */
export function createDbMetrics(registry) {
  const duration = new client.Histogram({
    name: 'db_query_duration_seconds',
    help: 'DB call latency',
    labelNames: ['operation'],
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  });
  const errors = new client.Counter({
    name: 'db_query_errors_total',
    help: 'DB calls that threw',
    labelNames: ['operation'],
    registers: [registry],
  });
  const inflight = new client.Gauge({
    name: 'db_inflight_queries',
    help: 'DB calls in progress',
    registers: [registry],
  });

  async function track(operation, fn) {
    const end = duration.startTimer({ operation });
    inflight.inc();
    try {
      return await fn();
    } catch (err) {
      errors.inc({ operation });
      throw err;
    } finally {
      inflight.dec();
      end();
    }
  }

  return { track, duration, errors, inflight };
}

export { signAdmissionToken, verifyAdmissionToken, signTestToken, TokenError, ISSUER } from './admission-token.js';
export {
  signSession, verifySession, signTestSession, SessionError, userIdForEmail, normalizeEmail, readCookie,
  sessionFromRequest, sessionCookie, clearSessionCookie, SESSION_COOKIE, SESSION_ISSUER, DEFAULT_SESSION_SECRET,
} from './session.js';
export { createPool, withTransaction, DEFAULT_DATABASE_URL } from './db.js';
export { createKafka, createProducer, createConsumer, validateEnvelope, parseEnvelope, EnvelopeError, ensureTopics, DEFAULT_PARTITIONS } from './kafka.js';
export { startWithCleanup } from './shutdown.js';
export { startIdempotentConsumer, backoffMs } from './consumer.js';
export { listDlq, replayDlq } from './dlq.js';
export {
  TICKET_CODE_PERIOD_SECONDS, ticketWindowAt, rotatingTicketCode, parseTicketCode, ticketCodeMatches,
  ensureTicketColumns, withTicketColumns, TICKET_SCHEMA_DDL,
} from './tickets.js';
