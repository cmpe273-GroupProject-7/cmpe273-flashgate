import { Redis } from 'ioredis';
import { start, env } from '@flashgate/common';
import { buildApp } from './app.js';

const SERVICE = 'admission';
const PORT = Number(env('PORT', '3002'));

const redis = new Redis(env('REDIS_URL', 'redis://localhost:6379'));
const { app, controller } = buildApp({
  redis,
  secret: env('ADMISSION_SECRET'),
  tokenTtlSeconds: Number(env('ADMISSION_TOKEN_TTL_SECONDS', '300')),
  rate: Number(env('ADMIT_RATE', '10')),
  maxBatch: Number(env('ADMIT_MAX_BATCH', '500')),
  tickMs: Number(env('ADMIT_TICK_MS', '200')),
  events: env('ADMISSION_EVENTS', '').split(',').map((s) => s.trim()).filter(Boolean),
});

controller.start();
const server = start(app, SERVICE, PORT);
server.on('close', () => { controller.stop(); redis.quit(); });
