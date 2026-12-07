import { env, createPool, startWithCleanup } from '@flashgate/common';
import { buildApp } from './app.js';

const SERVICE = 'inventory';
const PORT = Number(env('PORT', '3005'));

const pool = createPool(); // DATABASE_URL, PG_POOL_MAX
const { app, expirer } = buildApp({
  pool,
  holdTtlSeconds: Number(env('HOLD_TTL_SECONDS', '300')),
  expiryIntervalMs: Number(env('EXPIRY_INTERVAL_MS', '1000')),
  expiryBatchSize: Number(env('EXPIRY_BATCH_SIZE', '100')),
  transferLimit: Number(env('TICKET_TRANSFER_LIMIT', '2')), // face-value transfers per ticket (#145)
});

expirer.start();
startWithCleanup(app, SERVICE, PORT, async () => {
  expirer.stop();
  await pool.end();
});
