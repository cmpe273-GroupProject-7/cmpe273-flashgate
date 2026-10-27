import { createApp, start, env } from '@flashgate/common';

const SERVICE = 'query';
const PORT = Number(env('PORT', '3010'));

const { app } = createApp(SERVICE);

// TODO(Ushasri): CQRS read side: event listing and availability served from Redis read model

start(app, SERVICE, PORT);
