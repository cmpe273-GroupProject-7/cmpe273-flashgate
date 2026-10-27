import { createApp, start, env } from '@flashgate/common';

const SERVICE = 'saga';
const PORT = Number(env('PORT', '3006'));

const { app } = createApp(SERVICE);

// TODO(Sukruti): Saga orchestrator for booking/payment lifecycle: confirm hold on payment success, release on failure/timeout

start(app, SERVICE, PORT);
