import { Redis } from 'ioredis';
import { start, env } from '@flashgate/common';
import { buildApp } from './app.js';

const SERVICE = 'gateway';
const PORT = Number(env('PORT', '3003'));

const redis = new Redis(env('REDIS_URL', 'redis://localhost:6379'));
const { app } = buildApp({
  redis,
  secret: env('ADMISSION_SECRET'),
  bookingUrl: env('BOOKING_URL', 'http://localhost:3004'),
  bookingTimeoutMs: Number(env('BOOKING_TIMEOUT_MS', '5000')),
});

const server = start(app, SERVICE, PORT);
server.on('close', () => redis.quit());
