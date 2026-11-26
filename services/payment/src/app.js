import { createApp, log } from '@flashgate/common';
import { createPayment, getPayment, cancelPayment, processDue, PaymentError } from './payments.js';

const SERVICE = 'payment';

/**
 * HTTP API (internal; only the saga calls it) + the worker loop that finishes payments. Separate from index.js so
 * tests can inject a pool and settings.
 *
 *   POST /payments                  { holdId, userId, amountCents, paymentMethod, idempotencyKey, deadline }
 *                                   202 new (PROCESSING) | 200 same key again | 400 | 409 | 422 deadline_passed
 *   GET  /payments/:holdId          200 | 404
 *   POST /payments/:holdId/cancel   200 (status tells the saga what to do) | 404
 */
export function buildApp({ pool, config = {}, pollIntervalMs = 100, errorBackoffMs = 1000, batchSize = 50, random }) {
  const { app, registry, client } = createApp(SERVICE);

  const requests = new client.Counter({
    name: 'payment_requests_total',
    help: 'POST /payments results: created, replayed (same idempotency key), rejected',
    labelNames: ['result'],
    registers: [registry],
  });
  const completed = new client.Counter({
    name: 'payments_completed_total',
    help: 'Payments finished by the worker, by status and failure reason',
    labelNames: ['status', 'reason'],
    registers: [registry],
  });
  const retries = new client.Counter({
    name: 'payment_retries_total',
    help: 'Processor errors retried with backoff inside the deadline (the payment stays PROCESSING)',
    registers: [registry],
  });
  const cancels = new client.Counter({
    name: 'payment_cancels_total',
    help: 'Cancel requests (saga timeout): cancelled = still processing, too_late = already finished',
    labelNames: ['result'],
    registers: [registry],
  });
  const workerErrors = new client.Counter({
    name: 'payment_worker_errors_total',
    help: 'Worker batches that failed and were rolled back',
    registers: [registry],
  });
  const duration = new client.Histogram({
    name: 'payment_completion_seconds',
    help: 'Time from payment created to finished',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120],
    registers: [registry],
  });
  // Read from the table on every scrape, so it is right after a restart.
  new client.Gauge({
    name: 'payments_processing',
    help: 'Payments started but not finished or cancelled yet',
    registers: [registry],
    async collect() {
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM payments WHERE status = 'PROCESSING'");
      this.set(rows[0].n);
    },
  });

  app.post('/payments', async (req, res, next) => {
    try {
      const { created, payment } = await createPayment(pool, req.body);
      requests.inc({ result: created ? 'created' : 'replayed' });
      res.status(created ? 202 : 200).json(payment);
    } catch (err) {
      if (err instanceof PaymentError) requests.inc({ result: 'rejected' });
      next(err);
    }
  });

  app.get('/payments/:holdId', async (req, res, next) => {
    try {
      res.json(await getPayment(pool, req.params.holdId));
    } catch (err) { next(err); }
  });

  app.post('/payments/:holdId/cancel', async (req, res, next) => {
    try {
      const { cancelled, payment } = await cancelPayment(pool, req.params.holdId);
      cancels.inc({ result: cancelled ? 'cancelled' : 'too_late' });
      if (cancelled) log(SERVICE, 'info', 'payment cancelled', { holdId: payment.holdId });
      res.json(payment);
    } catch (err) { next(err); }
  });

  // Errors are JSON with a stable code.
  app.use((err, _req, res, _next) => {
    if (err instanceof PaymentError) return res.status(err.status).json({ error: err.code, message: err.message });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad_request', message: 'body is not valid JSON' });
    log(SERVICE, 'error', 'request failed', { message: err.message });
    res.status(500).json({ error: 'internal', message: 'try again' });
  });

  let running = false;
  let timer;
  let inFlight = Promise.resolve();

  async function tick() {
    let delay = pollIntervalMs;
    try {
      const done = await processDue(pool, {
        ...config, random, batchSize,
        onRetry: (r) => {
          retries.inc();
          log(SERVICE, 'warn', 'processor error, will retry', r);
        },
      });
      for (const p of done) {
        completed.inc({ status: p.status, reason: p.reason ?? '' });
        duration.observe(p.ageMs / 1000);
        log(SERVICE, 'info', 'payment finished', p);
      }
      if (done.length === batchSize) delay = 0;
    } catch (err) {
      workerErrors.inc();
      log(SERVICE, 'error', 'payment batch failed, will retry', { message: err.message });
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
    /** Finish the batch in flight (so it commits or rolls back cleanly), then stop. */
    async stop() {
      running = false;
      clearTimeout(timer);
      await inFlight;
    },
  };

  return { app, loop, registry };
}
