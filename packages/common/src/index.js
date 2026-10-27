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
