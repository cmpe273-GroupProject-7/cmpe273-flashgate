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
  // Same secret as the gateway, which issues the session cookie (contracts/session.md).
  sessionSecret: env('SESSION_SECRET', 'dev-only-session-secret'),
  // true: joining needs a signed-in user. Off by default so k6 and the drills can still join with any userId.
  authRequired: env('AUTH_REQUIRED', 'false') === 'true',
  // on: joins only for real events (#117). Off by default so check:fifo and the k6 waiting-room test can use
  // throwaway event ids; the AWS override turns it on.
  eventCheck: env('INGRESS_EVENT_CHECK', 'off') === 'on',
});

const server = start(app, SERVICE, PORT);
server.on('close', () => redis.quit());
