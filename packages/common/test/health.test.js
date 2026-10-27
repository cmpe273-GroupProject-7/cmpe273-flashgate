import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.js';

test('createApp exposes /healthz and /metrics', async () => {
  const { app } = createApp('test-svc');
  const server = app.listen(0);
  const { port } = server.address();
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    assert.deepEqual(health, { status: 'ok', service: 'test-svc' });
    const metrics = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
    assert.match(metrics, /http_request_duration_seconds/);
  } finally {
    server.close();
  }
});
