import { createApp } from '@flashgate/common';
import { Admitter } from './admitter.js';
import { AdmissionController } from './controller.js';

const SERVICE = 'admission';

/**
 * Build the admission app + controller. Separate from index.js so tests can inject a Redis client.
 * @param {{ redis: import('ioredis').Redis, secret: string, tokenTtlSeconds?: number, rate: number,
 *           maxBatch?: number, tickMs?: number, events?: string[] }} deps
 */
export function buildApp({ redis, secret, tokenTtlSeconds, rate, maxBatch, tickMs, events }) {
  const { app, registry, client } = createApp(SERVICE);
  const admitter = new Admitter(redis, { secret, tokenTtlSeconds });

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
  const controller = new AdmissionController(admitter, { rate, maxBatch, tickMs, events, metrics });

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
    res.json({ rate: controller.rate, events: [...controller.events] });
  });

  return { app, admitter, controller };
}
