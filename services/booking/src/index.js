import { createApp, start, env } from '@flashgate/common';

const SERVICE = 'booking';
const PORT = Number(env('PORT', '3004'));

const { app } = createApp(SERVICE);

// TODO(Juilee): Booking command service: idempotency keys, call inventory for holds, write outbox rows, expose reserve/pay/get endpoints

start(app, SERVICE, PORT);
