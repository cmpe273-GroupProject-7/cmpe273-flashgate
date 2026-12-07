import { Redis } from 'ioredis';
import { env, log, createPool, startWithCleanup, ensureTicketColumns } from '@flashgate/common';
import { buildApp, DEV_TICKET_CODE_SECRET } from './app.js';

const SERVICE = 'booking';
const PORT = Number(env('PORT', '3004'));

const pool = createPool(); // DATABASE_URL, PG_POOL_MAX

// tickets.owner_id / transfers / checked_in_at and ticket_transfers (#145) for a database created before them.
// Reserve and pay never read them, so a failure here does not stop booking: the ticket queries add them on first use.
try {
  if (await ensureTicketColumns(pool)) log(SERVICE, 'info', 'added the ticket transfer and check-in columns');
} catch (err) {
  log(SERVICE, 'error', 'could not add the ticket columns yet', { message: err.message, code: err.code });
}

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
  transferLimit: Number(env('TICKET_TRANSFER_LIMIT', '2')), // the same default as inventory, which enforces it
});

startWithCleanup(app, SERVICE, PORT, async () => {
  await pool.end();
  await redis.quit();
});
