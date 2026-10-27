import { createApp, start, env } from '@flashgate/common';

const SERVICE = 'inventory';
const PORT = Number(env('PORT', '3005'));

const { app } = createApp(SERVICE);

// TODO(Juilee): Inventory service: atomic hold/confirm/release with TTL against PostgreSQL unique constraints; hold expiry worker

start(app, SERVICE, PORT);
