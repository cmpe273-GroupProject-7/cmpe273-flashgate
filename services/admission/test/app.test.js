import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { tryConnect, uniqueEvent, cleanup, REDIS_URL } from './helpers.js';
import { WaitingRoomQueue } from '../../ingress/src/queue.js';

let redis;
before(async () => { redis = await tryConnect(); });
after(async () => { await redis?.quit(); });

test('exports the admission metrics from contracts/metrics.md', async (t) => {
  if (!redis) return t.skip(`Redis not reachable at ${REDIS_URL}`);
  const eventId = uniqueEvent();
  const { app, controller } = buildApp({ redis, secret: 's', rate: 5, events: [eventId] });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await new WaitingRoomQueue(redis).join(eventId, 'alice');
    controller.lastTick -= 1000;
    await controller.tick();

    const metrics = await (await fetch(`${base}/metrics`)).text();
    assert.match(metrics, new RegExp(`admission_rate\\{[^}]*event="${eventId}"[^}]*\\} 5`));
    assert.match(metrics, new RegExp(`admission_admitted_total\\{[^}]*event="${eventId}"[^}]*\\} 1`));
    assert.match(metrics, new RegExp(`admission_inflight\\{[^}]*event="${eventId}"[^}]*\\} 1`));
    assert.deepEqual(await (await fetch(`${base}/admission/status`)).json(),
      {
        rate: 5, baseRate: 5, minRate: 0, burst: 5, maxInflight: null, events: [eventId],
        feedback: { source: 'static', factor: 1 },
      });
  } finally {
    server.close();
    await cleanup(redis, eventId);
  }
});
