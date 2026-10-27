import { createApp, start, env } from '@flashgate/common';

const SERVICE = 'gateway';
const PORT = Number(env('PORT', '3003'));

const { app } = createApp(SERVICE);

// TODO(Juilee): Protected booking gateway: verify admission token signature, expiry, replay (Redis) and user binding before proxying to booking

start(app, SERVICE, PORT);
