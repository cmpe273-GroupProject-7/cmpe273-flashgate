import { Redis } from 'ioredis';
import { env, createPool, startWithCleanup } from '@flashgate/common';
import { buildApp, DEV_TICKET_CODE_SECRET } from './app.js';

const SERVICE = 'booking';
const PORT = Number(env('PORT', '3004'));

const pool = createPool(); // DATABASE_URL, PG_POOL_MAX
const redis = new Redis(env('REDIS_URL', 'redis://localhost:6379'));
const { app } = buildApp({
  pool,
  redis,
  inventoryUrl: env('INVENTORY_URL', 'http://localhost:3005'),
  holdTtlSeconds: Number(env('HOLD_TTL_SECONDS', '300')),
  inventoryTimeoutMs: Number(env('INVENTORY_TIMEOUT_MS', '3000')),
  idempotencyTtlSeconds: Number(env('IDEMPOTENCY_TTL_SECONDS', '86400')),
  // Rotating ticket codes (#145). The AWS deploy generates TICKET_CODE_SECRET once per host; DOOR_SCANNER_KEY is opt-in.
  ticketCodeSecret: env('TICKET_CODE_SECRET', DEV_TICKET_CODE_SECRET),
  doorScannerKey: env('DOOR_SCANNER_KEY', ''),
});

startWithCleanup(app, SERVICE, PORT, async () => {
  await pool.end();
  await redis.quit();
});
