import { Redis } from 'ioredis';
import { start, env } from '@flashgate/common';
import { buildApp } from './app.js';

const SERVICE = 'ingress';
const PORT = Number(env('PORT', '3001'));

const redis = new Redis(env('REDIS_URL', 'redis://localhost:6379'));
const { app } = buildApp({
  redis,
  streamIntervalMs: Number(env('STREAM_INTERVAL_MS', '1000')),
  defaultAdmitRate: Number(env('DEFAULT_ADMIT_RATE', '10')),
});

const server = start(app, SERVICE, PORT);
server.on('close', () => redis.quit());
