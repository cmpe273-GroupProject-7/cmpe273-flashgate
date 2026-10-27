import { createApp, start, env } from '@flashgate/common';

const SERVICE = 'admission';
const PORT = Number(env('PORT', '3002'));

const { app } = createApp(SERVICE);

// TODO(Thanzeel): Admission controller: pick oldest-first batches, adaptive token-bucket limiter with bounded in-flight, issue signed expiring single-use admission tokens

start(app, SERVICE, PORT);
