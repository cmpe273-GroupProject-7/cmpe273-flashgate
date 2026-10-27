import { createApp, start, env } from '@flashgate/common';

const SERVICE = 'ingress';
const PORT = Number(env('PORT', '3001'));

const { app } = createApp(SERVICE);

// TODO(Thanzeel): Join-queue endpoint: take next number from the atomic global sequencer (Redis INCR/Lua), insert opaque queue token into the Sorted Set, serve queue status (polling + SSE)

start(app, SERVICE, PORT);
