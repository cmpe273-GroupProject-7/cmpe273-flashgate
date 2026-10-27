import { createApp, start, env } from '@flashgate/common';

const SERVICE = 'payment';
const PORT = Number(env('PORT', '3007'));

const { app } = createApp(SERVICE);

// TODO(Sukruti): Payment service wrapping a mock/sandbox provider (Stripe test mode) with idempotent calls

start(app, SERVICE, PORT);
