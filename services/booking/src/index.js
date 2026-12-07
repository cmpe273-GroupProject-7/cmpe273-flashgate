import { Redis } from 'ioredis';
import { env, createPool, startWithCleanup, log } from '@flashgate/common';
import { buildApp } from './app.js';
import { LIST_INDEX_SQL } from './bookings.js';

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
});

// The bookings list (#168) reads holds by user. Deploys do not re-run schema.sql, so add its index here; a failure
// only slows that page down, so it must not stop booking from starting.
pool.query(LIST_INDEX_SQL).catch((err) => log(SERVICE, 'warn', 'could not create holds_user_idx', { message: err.message }));

startWithCleanup(app, SERVICE, PORT, async () => {
  await pool.end();
  await redis.quit();
});
