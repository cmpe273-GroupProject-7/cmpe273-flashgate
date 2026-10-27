import { createApp, start, env } from '@flashgate/common';

const SERVICE = 'notification';
const PORT = Number(env('PORT', '3008'));

const { app } = createApp(SERVICE);

// TODO(Sukruti): Notification service (email/push, mocked) driven by Kafka events

start(app, SERVICE, PORT);
