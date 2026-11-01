import { start, env, createPool } from '@flashgate/common';
import { buildApp } from './app.js';

const SERVICE = 'inventory';
const PORT = Number(env('PORT', '3005'));

const pool = createPool(); // DATABASE_URL, PG_POOL_MAX
const { app } = buildApp({
  pool,
  holdTtlSeconds: Number(env('HOLD_TTL_SECONDS', '300')),
});

// TODO(Juilee, J4): hold expiry worker (HELD past expires_at -> EXPIRED, write inventory-released)

const server = start(app, SERVICE, PORT);
server.on('close', () => pool.end());
