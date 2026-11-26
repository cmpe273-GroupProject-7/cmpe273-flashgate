import { createApp } from '@flashgate/common';
import { Admitter } from './admitter.js';
import { AdmissionController } from './controller.js';
import { StaticFeedback } from './feedback.js';

const SERVICE = 'admission';
const EVENT_ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/;

/**
 * Build the admission app + controller. Separate from index.js so tests can inject a Redis client.
 * @param {{ redis: import('ioredis').Redis, secret: string, tokenTtlSeconds?: number, rate: number,
 *           minRate?: number, burst?: number, maxInflight?: number, leaseSeconds?: number,
 *           maxBatch?: number, tickMs?: number, events?: string[], feedback?: { sample(): number } }} deps
 */
export function buildApp({
  redis, secret, tokenTtlSeconds, rate, minRate, burst, maxInflight, leaseSeconds, maxBatch, tickMs, events,
  feedback = new StaticFeedback(1),
}) {
  const { app, registry, client } = createApp(SERVICE);
  const admitter = new Admitter(redis, { secret, tokenTtlSeconds, maxInflight, leaseSeconds });

  const metrics = {
    rate: new client.Gauge({
      name: 'admission_rate',
      help: 'Current admission rate in users/second',
      labelNames: ['event'],
      registers: [registry],
    }),
    admitted: new client.Counter({
      name: 'admission_admitted_total',
      help: 'Users moved from the queue to admitted',
      labelNames: ['event'],
      registers: [registry],
    }),
  };
  const controller = new AdmissionController(admitter, {
    rate, minRate, burst, maxBatch, tickMs, events, feedback, metrics,
  });

  new client.Gauge({
    name: 'admission_inflight',
    help: 'Current bounded in-flight count',
    labelNames: ['event'],
    registers: [registry],
    async collect() {
      this.reset();
      for (const event of controller.events) this.set({ event }, await admitter.inflight(event));
    },
  });

  app.get('/admission/status', (_req, res) => {
    res.json({
      rate: controller.rate,
      baseRate: controller.baseRate,
      minRate: controller.minRate,
      burst: controller.burst,
      maxInflight: Number.isFinite(admitter.maxInflight) ? admitter.maxInflight : null,
      events: [...controller.events],
      feedback: controller.feedback.describe?.() ?? null,
    });
  });

  // Internal only (not routed by the edge proxy): ends an admitted user's in-flight lease early, so the
  // next user can be admitted without waiting for the lease to time out. Callers take eventId and
  // queueToken from the admission token's `eid` and `qt` claims once a checkout is confirmed or released.
  app.post('/admission/release', async (req, res, next) => {
    try {
      const { eventId, queueToken } = req.body ?? {};
      if (typeof eventId !== 'string' || !EVENT_ID_RE.test(eventId) || typeof queueToken !== 'string'
          || queueToken.length === 0 || queueToken.length > 256) {
        return res.status(400).json({ error: 'bad_request', message: 'eventId and queueToken are required' });
      }
      res.json(await admitter.release(eventId, queueToken));
    } catch (err) { next(err); }
  });

  return { app, admitter, controller };
}
