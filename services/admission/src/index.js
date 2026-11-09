import { Redis } from 'ioredis';
import { start, env } from '@flashgate/common';
import { buildApp } from './app.js';
import { StaticFeedback } from './feedback.js';

const SERVICE = 'admission';
const PORT = Number(env('PORT', '3002'));

const redis = new Redis(env('REDIS_URL', 'redis://localhost:6379'));
const { app, controller } = buildApp({
  redis,
  secret: env('ADMISSION_SECRET'),
  tokenTtlSeconds: Number(env('ADMISSION_TOKEN_TTL_SECONDS', '300')),
  rate: Number(env('ADMIT_RATE', '10')),
  minRate: Number(env('ADMIT_MIN_RATE', '1')),
  burst: Number(env('ADMIT_BURST', env('ADMIT_RATE', '10'))),
  maxInflight: Number(env('ADMIT_MAX_INFLIGHT', '200')) || Infinity, // 0 = no cap
  leaseSeconds: Number(env('ADMIT_LEASE_SECONDS', '600')),
  feedback: new StaticFeedback(Number(env('ADMIT_FEEDBACK_FACTOR', '1'))),
  maxBatch: Number(env('ADMIT_MAX_BATCH', '500')),
  tickMs: Number(env('ADMIT_TICK_MS', '200')),
  events: env('ADMISSION_EVENTS', '').split(',').map((s) => s.trim()).filter(Boolean),
});

controller.start();
const server = start(app, SERVICE, PORT);
server.on('close', () => { controller.stop(); redis.quit(); });
