import { createApp, start, env } from '@flashgate/common';

const SERVICE = 'outbox-publisher';
const PORT = Number(env('PORT', '3009'));

const { app } = createApp(SERVICE);

// TODO(Sukruti): Transactional outbox publisher: poll outbox table and publish to Kafka; includes idempotent-consumer helper and dead-letter handling

start(app, SERVICE, PORT);
