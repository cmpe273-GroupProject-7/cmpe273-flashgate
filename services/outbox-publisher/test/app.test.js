import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { tryIsolatedPool, insertRow, unpublishedIds, fakeProducer, DATABASE_URL } from './helpers.js';

let pool;
before(async () => { pool = await tryIsolatedPool(); });
after(async () => { await pool?.dispose(); });
// Each test starts with an empty private outbox, so rows left by one test never leak into the next.
beforeEach(async () => { await pool?.query('TRUNCATE outbox'); });

async function waitFor(check, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('the loop drains the backlog and /metrics reports it', async (t) => {
  if (!pool) return t.skip(`Postgres not reachable at ${DATABASE_URL}`);
  await insertRow(pool, { key: 'hold-1' });
  await insertRow(pool, { topic: 'payment-requested', key: 'hold-1' });

  const producer = fakeProducer();
  const { app, loop } = buildApp({ pool, producer, pollIntervalMs: 10 });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    loop.start();
    await waitFor(async () => (await unpublishedIds(pool)).length === 0);

    const text = await (await fetch(`${base}/metrics`)).text();
    assert.match(text, /outbox_published_total\{topic="booking-created",service="outbox-publisher"\} 1/);
    assert.match(text, /outbox_published_total\{topic="payment-requested",service="outbox-publisher"\} 1/);
    assert.match(text, /outbox_unpublished_rows\{service="outbox-publisher"\} 0/);
    assert.match(text, /outbox_lag_seconds\{service="outbox-publisher"\} 0/);
  } finally {
    await loop.stop();
    server.close();
  }
});

test('a set-aside row is counted, logged once and not reported as backlog', async (t) => {
  if (!pool) return t.skip(`Postgres not reachable at ${DATABASE_URL}`);
  await insertRow(pool, { topic: 'booking_created', key: 'hold-typo' });
  await insertRow(pool, { key: 'hold-ok' });

  const producer = fakeProducer();
  const { app, loop } = buildApp({ pool, producer, pollIntervalMs: 10 });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    loop.start();
    await waitFor(async () => (await unpublishedIds(pool)).length === 0);

    const text = await (await fetch(`${base}/metrics`)).text();
    assert.match(text, /outbox_failed_rows_total\{topic="booking_created",service="outbox-publisher"\} 1/);
    assert.match(text, /outbox_unpublished_rows\{service="outbox-publisher"\} 0/);
    assert.equal(producer.sent.length, 1);
  } finally {
    await loop.stop();
    server.close();
  }
});

test('after a restart, /metrics still shows how many rows are set aside (read from the table)', async (t) => {
  if (!pool) return t.skip(`Postgres not reachable at ${DATABASE_URL}`);
  await insertRow(pool, { topic: 'nope', key: 'hold-broken' });

  // First process: sets the row aside.
  const first = buildApp({ pool, producer: fakeProducer(), pollIntervalMs: 10 });
  first.loop.start();
  await waitFor(async () => (await pool.query('SELECT 1 FROM outbox WHERE failed_at IS NOT NULL')).rowCount === 1);
  await first.loop.stop();

  // Restarted process: fresh in-memory counters, same table.
  const { app } = buildApp({ pool, producer: fakeProducer() });
  const server = app.listen(0);
  try {
    const text = await (await fetch(`http://127.0.0.1:${server.address().port}/metrics`)).text();
    assert.match(text, /outbox_failed_rows\{service="outbox-publisher"\} 1/);
    assert.doesNotMatch(text, /outbox_failed_rows_total\{topic="nope"/);
  } finally {
    server.close();
  }
});

test('a failing broker is counted and retried, not fatal', async (t) => {
  if (!pool) return t.skip(`Postgres not reachable at ${DATABASE_URL}`);
  await insertRow(pool, { key: 'hold-retry' });

  let fail = true;
  const producer = fakeProducer();
  const flaky = { async publish(items) { if (fail) throw new Error('broker down'); return producer.publish(items); } };
  const { app, loop } = buildApp({ pool, producer: flaky, pollIntervalMs: 10, errorBackoffMs: 10 });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    loop.start();
    await waitFor(async () => /outbox_publish_errors_total\{service="outbox-publisher"\} [1-9]/.test(
      await (await fetch(`${base}/metrics`)).text(),
    ));
    assert.equal((await unpublishedIds(pool)).length, 1);

    fail = false;
    await waitFor(async () => (await unpublishedIds(pool)).length === 0);
    assert.equal(producer.sent.length, 1);
  } finally {
    await loop.stop();
    server.close();
  }
});
