import { Redis } from 'ioredis';
import { start, env } from '@flashgate/common';
import { buildApp } from './app.js';
import { StaticFeedback, PrometheusFeedback } from './feedback.js';

const SERVICE = 'admission';
const PORT = Number(env('PORT', '3002'));

// T7: with PROMETHEUS_URL set (compose does), the rate follows booking/inventory DB health
// (contracts/metrics.md); without it, a static factor as in T4.
const PROMETHEUS_URL = env('PROMETHEUS_URL', '');
const num = (name) => (process.env[name] === undefined || process.env[name] === '' ? undefined : Number(process.env[name]));
const feedback = PROMETHEUS_URL
  ? new PrometheusFeedback({
    url: PROMETHEUS_URL,
    pollMs: Number(env('BACKPRESSURE_POLL_SECONDS', '5')) * 1000,
    recoveryStep: Number(env('BACKPRESSURE_RECOVERY_STEP', '0.2')),
    thresholds: {
      dbP95Seconds: { ok: num('BACKPRESSURE_P95_OK_SECONDS'), bad: num('BACKPRESSURE_P95_BAD_SECONDS') },
      dbErrorsPerSecond: { ok: num('BACKPRESSURE_ERRORS_OK'), bad: num('BACKPRESSURE_ERRORS_BAD') },
      dbInflight: { ok: num('BACKPRESSURE_INFLIGHT_OK'), bad: num('BACKPRESSURE_INFLIGHT_BAD') },
      booking5xxRatio: { ok: num('BACKPRESSURE_5XX_OK'), bad: num('BACKPRESSURE_5XX_BAD') },
    },
  })
  : new StaticFeedback(Number(env('ADMIT_FEEDBACK_FACTOR', '1')));

const redis = new Redis(env('REDIS_URL', 'redis://localhost:6379'));
const { app, controller } = buildApp({
  redis,
  secret: env('ADMISSION_SECRET'),
  tokenTtlSeconds: Number(env('ADMISSION_TOKEN_TTL_SECONDS', '300')),
  rate: Number(env('ADMIT_RATE', '10')),
  minRate: Number(env('ADMIT_MIN_RATE', '1')),
  burst: Number(env('ADMIT_BURST', env('ADMIT_RATE', '10'))),
  maxInflight: Number(env('ADMIT_MAX_INFLIGHT', '200')) || Infinity, // 0 = no cap
  // A slot lasts as long as the admission token by default (#117): after the token expires the user can no longer
  // reserve, so holding their slot longer only keeps others out.
  leaseSeconds: Number(env('ADMIT_LEASE_SECONDS', env('ADMISSION_TOKEN_TTL_SECONDS', '300'))),
  feedback,
  maxBatch: Number(env('ADMIT_MAX_BATCH', '500')),
  tickMs: Number(env('ADMIT_TICK_MS', '200')),
  events: env('ADMISSION_EVENTS', '').split(',').map((s) => s.trim()).filter(Boolean),
});

controller.start();
const server = start(app, SERVICE, PORT);
server.on('close', () => { controller.stop(); redis.quit(); });
