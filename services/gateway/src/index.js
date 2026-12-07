import { Redis } from 'ioredis';
import { start, env } from '@flashgate/common';
import { buildApp } from './app.js';
import { createMailer } from './mailer.js';
import { parseAdminEmails } from './admin.js';

const SERVICE = 'gateway';
const PORT = Number(env('PORT', '3003'));

const redis = new Redis(env('REDIS_URL', 'redis://localhost:6379'));
const { app } = buildApp({
  redis,
  secret: env('ADMISSION_SECRET'),
  bookingUrl: env('BOOKING_URL', 'http://localhost:3004'),
  bookingTimeoutMs: Number(env('BOOKING_TIMEOUT_MS', '5000')),
  sessionSecret: env('SESSION_SECRET', 'dev-only-session-secret'),
  sessionTtlSeconds: Number(env('SESSION_TTL_SECONDS', '43200')),
  // true behind HTTPS (AWS): the browser then only sends the session cookie over TLS.
  cookieSecure: env('COOKIE_SECURE', 'false') === 'true',
  // No SMTP_URL: codes are written to this service's log (local development only).
  mailer: createMailer({ smtpUrl: process.env.SMTP_URL || undefined, from: process.env.MAIL_FROM || undefined }),
  devCodes: env('AUTH_DEV_CODES', 'false') === 'true',
  // true: booking needs a signed-in user. Off by default so k6, the drills and the check scripts still run.
  authRequired: env('AUTH_REQUIRED', 'false') === 'true',
  // Admin page (#169): signed-in users with one of these emails can create events.
  adminEmails: parseAdminEmails(process.env.ADMIN_EMAILS),
  inventoryUrl: env('INVENTORY_URL', 'http://localhost:3005'),
  projectorUrl: env('PROJECTOR_URL', 'http://localhost:3011'),
});

const server = start(app, SERVICE, PORT);
server.on('close', () => redis.quit());
