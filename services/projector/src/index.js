import { createApp, start, env } from '@flashgate/common';

const SERVICE = 'projector';
const PORT = Number(env('PORT', '3011'));

const { app } = createApp(SERVICE);

// TODO(Ushasri): Kafka consumer that projects booking/inventory events into the Redis read model

start(app, SERVICE, PORT);
