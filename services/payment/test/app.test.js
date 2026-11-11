import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { tryIsolatedPool, paymentBody, outboxRows, until, DATABASE_URL } from './helpers.js';

let pool;
let server;
let base;
let loop;
before(async () => {
  pool = await tryIsolatedPool();
  if (!pool) return;
  const built = buildApp({ pool, pollIntervalMs: 20 });
  loop = built.loop;
  server = built.app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await loop?.stop();
  await new Promise((r) => (server ? server.close(r) : r()));
  await pool?.dispose();
});
beforeEach(async () => { await pool?.query('TRUNCATE payments, outbox'); });

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('HTTP: 202 new, 200 same key, worker finishes it, GET shows SUCCEEDED, cancel is too late', async (t) => {
  if (skipIfNoPg(t)) return;
  loop.start();
  try {
    const body = paymentBody();
    const created = await call('POST', '/payments', body);
    assert.equal(created.status, 202);
    assert.deepEqual(Object.keys(created.body).sort(), ['amountCents', 'deadline', 'failureReason', 'holdId', 'paymentId', 'status', 'userId']);
    assert.equal(created.body.status, 'PROCESSING');

    const replay = await call('POST', '/payments', body);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.paymentId, created.body.paymentId);

    const got = await until(async () => {
      const r = await call('GET', `/payments/${body.holdId}`);
      return r.body.status === 'SUCCEEDED' && r;
    });
    assert.equal(got.status, 200);

    const cancel = await call('POST', `/payments/${body.holdId}/cancel`);
    assert.deepEqual([cancel.status, cancel.body.status], [200, 'SUCCEEDED']);
    assert.equal((await outboxRows(pool)).length, 1);
  } finally {
    await loop.stop();
  }
});

test('HTTP: errors are JSON with a stable code', async (t) => {
  if (skipIfNoPg(t)) return;
  const bad = await call('POST', '/payments', { holdId: 'x' });
  assert.deepEqual([bad.status, bad.body.error], [400, 'bad_request']);
  assert.match(bad.body.message, /paymentMethod is required/);

  const notJson = await call('POST', '/payments', '{oops');
  assert.deepEqual([notJson.status, notJson.body.error], [400, 'bad_request']);

  const body = paymentBody({ paymentMethod: 'tok_slow' });
  await call('POST', '/payments', body);
  const conflict = await call('POST', '/payments', { ...body, idempotencyKey: 'other' });
  assert.deepEqual([conflict.status, conflict.body.error], [409, 'payment_exists_for_hold']);

  const late = await call('POST', '/payments', paymentBody({ deadline: new Date(Date.now() - 1).toISOString() }));
  assert.deepEqual([late.status, late.body.error], [422, 'deadline_passed']);

  const missing = await call('GET', '/payments/00000000-0000-0000-0000-000000000000');
  assert.deepEqual([missing.status, missing.body.error], [404, 'payment_not_found']);

  const cancelled = await call('POST', `/payments/${body.holdId}/cancel`);
  assert.deepEqual([cancelled.status, cancelled.body.status], [200, 'CANCELLED']);
});

test('/metrics reports requests, cancels and the processing gauge (read from the table)', async (t) => {
  if (skipIfNoPg(t)) return;
  await call('POST', '/payments', paymentBody({ paymentMethod: 'tok_slow' }));
  const text = await (await fetch(`${base}/metrics`)).text();
  assert.match(text, /payment_requests_total\{result="created",service="payment"\} \d+/);
  assert.match(text, /payments_processing\{service="payment"\} 1/);
  assert.match(text, /payment_cancels_total/);
  assert.match(text, /payments_completed_total/);
});
