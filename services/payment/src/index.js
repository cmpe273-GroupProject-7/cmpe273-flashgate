import { startWithCleanup, env, log, createPool } from '@flashgate/common';
import { buildApp } from './app.js';
import { readConfig, survivePostgresDrops } from './payments.js';

const SERVICE = 'payment';
const PORT = Number(env('PORT', '3007'));

// PAYMENT_LATENCY_MS, PAYMENT_FAILURE_RATE, PAYMENT_TIMEOUT_GRACE_MS, PAYMENT_LATE_SUCCESS_MARGIN_MS,
// PAYMENT_MAX_ATTEMPTS, PAYMENT_RETRY_BASE_MS, PAYMENT_RETRY_CAP_MS, PAYMENT_RETRY_MARGIN_MS
const config = readConfig();
const pool = survivePostgresDrops(createPool(), (err) => // DATABASE_URL, PG_POOL_MAX
  log(SERVICE, 'error', 'postgres connection dropped', { message: err.message }));

const { app, loop } = buildApp({ pool, config, pollIntervalMs: Number(env('PAYMENT_POLL_MS', '100')) });

log(SERVICE, 'info', 'config', config);
loop.start();
// On SIGTERM: finish the batch in flight, then close Postgres.
startWithCleanup(app, SERVICE, PORT, async () => {
  await loop.stop();
  await pool.end();
});
