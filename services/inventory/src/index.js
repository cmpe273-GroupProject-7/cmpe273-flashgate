import { env, log, createPool, startWithCleanup } from '@flashgate/common';
import { buildApp } from './app.js';
import { ensureExtensionColumn } from './store.js';

const SERVICE = 'inventory';
const PORT = Number(env('PORT', '3005'));

const pool = createPool(); // DATABASE_URL, PG_POOL_MAX

// holds.extended_at (#141) for a database created before it. Holds, confirm, release and expiry never read the
// column, so a failure here does not stop inventory: extend adds the column itself on first use.
try {
  if (await ensureExtensionColumn(pool)) log(SERVICE, 'info', 'added holds.extended_at');
} catch (err) {
  log(SERVICE, 'error', 'could not add holds.extended_at yet', { message: err.message, code: err.code });
}

const { app, expirer } = buildApp({
  pool,
  holdTtlSeconds: Number(env('HOLD_TTL_SECONDS', '300')),
  expiryIntervalMs: Number(env('EXPIRY_INTERVAL_MS', '1000')),
  expiryBatchSize: Number(env('EXPIRY_BATCH_SIZE', '100')),
});

expirer.start();
startWithCleanup(app, SERVICE, PORT, async () => {
  expirer.stop();
  await pool.end();
});
