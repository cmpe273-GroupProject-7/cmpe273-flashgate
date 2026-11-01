import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { tryConnect, seedEvent, cleanup, listen, post, closeAgent, DATABASE_URL } from './helpers.js';

let pool;
let server;
before(async () => {
  pool = await tryConnect();
  if (pool) server = listen(buildApp({ pool, holdTtlSeconds: 60 }).app);
});
after(async () => {
  closeAgent();
  await server?.close();
  await pool?.end();
});

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };

test('HTTP: hold -> replay -> get -> confirm, with contract status codes', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 5);
  try {
    const body = { eventId, userId: 'alice', quantity: 2, holdId: randomUUID() };
    const created = await post(server.base, '/inventory/holds', body);
    assert.equal(created.status, 201);
    assert.deepEqual(Object.keys(created.body).sort(), ['eventId', 'expiresAt', 'holdId', 'status', 'ticketIds', 'userId']);
    const ttl = (Date.parse(created.body.expiresAt) - Date.now()) / 1000;
    assert.ok(ttl > 50 && ttl <= 61, `default ttl from holdTtlSeconds, got ${ttl}`);

    const replay = await post(server.base, '/inventory/holds', body);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, created.body);

    const got = await (await fetch(`${server.base}/inventory/holds/${body.holdId}`)).json();
    assert.deepEqual(got, created.body);

    const confirmed = await post(server.base, `/inventory/holds/${body.holdId}/confirm`);
    assert.deepEqual([confirmed.status, confirmed.body.status], [200, 'CONFIRMED']);
    const release = await post(server.base, `/inventory/holds/${body.holdId}/release`);
    assert.deepEqual([release.status, release.body.error], [409, 'hold_confirmed']);
  } finally { await cleanup(pool, eventId); }
});

test('HTTP: errors are JSON with a stable error code', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 1);
  try {
    const bad = await post(server.base, '/inventory/holds', { eventId, userId: 'alice', quantity: 9, holdId: randomUUID() });
    assert.deepEqual([bad.status, bad.body.error], [400, 'bad_request']);

    await post(server.base, '/inventory/holds', { eventId, userId: 'alice', quantity: 1, holdId: randomUUID() });
    const soldOut = await post(server.base, '/inventory/holds', { eventId, userId: 'bob', quantity: 1, holdId: randomUUID() });
    assert.deepEqual([soldOut.status, soldOut.body.error], [409, 'sold_out']);

    const missing = await fetch(`${server.base}/inventory/holds/${randomUUID()}`);
    assert.deepEqual([missing.status, (await missing.json()).error], [404, 'hold_not_found']);

    const badReason = await post(server.base, `/inventory/holds/${randomUUID()}/release`, { reason: 'NOPE' });
    assert.deepEqual([badReason.status, badReason.body.error], [400, 'bad_request']);
  } finally { await cleanup(pool, eventId); }
});

test('exports the contracts/metrics.md DB metrics; sold out is not counted as a DB error', async (t) => {
  if (skipIfNoPg(t)) return;
  // Fresh app so counters start at zero.
  const local = listen(buildApp({ pool }).app);
  const eventId = await seedEvent(pool, 1);
  try {
    await post(local.base, '/inventory/holds', { eventId, userId: 'alice', quantity: 1, holdId: randomUUID() });
    await post(local.base, '/inventory/holds', { eventId, userId: 'bob', quantity: 1, holdId: randomUUID() });

    const metrics = await (await fetch(`${local.base}/metrics`)).text();
    assert.match(metrics, /db_query_duration_seconds_count\{[^}]*operation="hold"[^}]*\} 2/);
    assert.match(metrics, /db_inflight_queries\{[^}]*\} 0/);
    assert.doesNotMatch(metrics, /db_query_errors_total\{[^}]*operation="hold"/);
    assert.match(metrics, /inventory_hold_requests_total\{[^}]*outcome="held"[^}]*\} 1/);
    assert.match(metrics, /inventory_hold_requests_total\{[^}]*outcome="sold_out"[^}]*\} 1/);
    assert.match(metrics, /service="inventory"/);
  } finally {
    await local.close();
    await cleanup(pool, eventId);
  }
});
