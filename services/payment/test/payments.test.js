import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateEnvelope } from '@flashgate/common';
import {
  createPayment, cancelPayment, getPayment, processDue, readConfig, decide, PaymentError, REASONS,
} from '../src/payments.js';
import { tryIsolatedPool, paymentBody, outboxRows, paymentRow, sleep, until, failOnOutboxInsert, DATABASE_URL } from './helpers.js';

let pool;
before(async () => { pool = await tryIsolatedPool(); });
after(async () => { await pool?.dispose(); });
beforeEach(async () => { await pool?.query('TRUNCATE payments, outbox'); });

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };

const schema = (name) => JSON.parse(readFileSync(new URL(`../../../contracts/events/${name}.json`, import.meta.url), 'utf8'));

/** The outbox row as the publisher will send it, checked against the contract. */
function assertContractEvent(row, topic) {
  assert.equal(row.topic, topic);
  const envelope = { eventId: row.event_id, type: row.topic, version: 1, occurredAt: row.created_at.toISOString(), aggregateId: row.key, payload: row.payload };
  validateEnvelope(envelope);
  const { required, properties } = schema(topic).properties.payload;
  for (const field of required) assert.ok(field in row.payload, `${topic} payload is missing ${field}`);
  for (const [field, value] of Object.entries(row.payload)) {
    assert.ok(field in properties, `${topic} payload has unknown field ${field}`);
    assert.equal(typeof value, properties[field].type === 'integer' ? 'number' : properties[field].type, `${topic}.${field}`);
  }
  assert.equal(row.key, row.payload.holdId, 'key = aggregateId = payload.holdId');
}

const rejects = (promise, status, code) => assert.rejects(promise, (err) => {
  assert.ok(err instanceof PaymentError, err.message);
  assert.deepEqual([err.status, err.code], [status, code]);
  return true;
});

test('decide(): test cards and the failure rate', () => {
  assert.deepEqual(decide('tok_visa'), { status: 'SUCCEEDED' });
  assert.deepEqual(decide('tok_lateSuccess'), { status: 'SUCCEEDED' });
  assert.deepEqual(decide('tok_chargeDeclined'), { status: 'FAILED', reason: 'card_declined' });
  assert.deepEqual(decide('tok_mastercard'), { status: 'FAILED', reason: 'invalid_payment_method' }, 'no default success');
  assert.deepEqual(decide('tok_visa', { failureRate: 0.2, random: () => 0.1 }), { status: 'FAILED', reason: 'processor_error' });
  assert.deepEqual(decide('tok_visa', { failureRate: 0.2, random: () => 0.3 }), { status: 'SUCCEEDED' });
  assert.deepEqual(decide('tok_chargeDeclined', { failureRate: 0 }), { status: 'FAILED', reason: 'card_declined' }, 'rate never turns a decline into a success');
});

test('readConfig(): defaults, env values, and bad values stop startup', () => {
  assert.deepEqual(readConfig({}), {
    latencyMs: 0, failureRate: 0, timeoutGraceMs: 30000, lateSuccessMarginMs: 2000,
    maxAttempts: 3, retryBaseMs: 1000, retryCapMs: 8000, retryMarginMs: 1000,
  });
  assert.equal(readConfig({ PAYMENT_MAX_ATTEMPTS: '5' }).maxAttempts, 5);
  assert.throws(() => readConfig({ PAYMENT_MAX_ATTEMPTS: '0' }), /PAYMENT_MAX_ATTEMPTS/, 'at least one try');
  assert.deepEqual(readConfig({ PAYMENT_LATENCY_MS: '250', PAYMENT_FAILURE_RATE: '0.2' }).failureRate, 0.2);
  assert.equal(readConfig({ PAYMENT_LATENCY_MS: '250' }).latencyMs, 250);
  assert.throws(() => readConfig({ PAYMENT_FAILURE_RATE: '1.5' }), /PAYMENT_FAILURE_RATE/);
  assert.throws(() => readConfig({ PAYMENT_LATENCY_MS: 'slow' }), /PAYMENT_LATENCY_MS/);
  assert.throws(() => readConfig({ PAYMENT_LATENCY_MS: '-1' }), /PAYMENT_LATENCY_MS/);
});

test('tok_visa: PROCESSING, then SUCCEEDED with one payment-succeeded event that matches the contract', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody();
  const { created, payment } = await createPayment(pool, body);
  assert.equal(created, true);
  assert.equal(payment.status, 'PROCESSING');
  assert.match(payment.paymentId, /^pay_/);
  assert.deepEqual(await outboxRows(pool), [], 'no event until the payment finishes');

  const done = await processDue(pool);
  assert.deepEqual(done.map((d) => [d.holdId, d.status]), [[body.holdId, 'SUCCEEDED']]);
  assert.equal((await getPayment(pool, body.holdId)).status, 'SUCCEEDED');

  const events = await outboxRows(pool);
  assert.equal(events.length, 1);
  assertContractEvent(events[0], 'payment-succeeded');
  assert.deepEqual(events[0].payload, { holdId: body.holdId, paymentId: payment.paymentId, amountCents: 10000, userId: 'alice' });

  assert.deepEqual(await processDue(pool), [], 'a finished payment is never finished again');
  assert.equal((await outboxRows(pool)).length, 1);
});

test('same idempotency key again (before and after it finishes) -> same payment, charged once (issue #17)', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody();
  const first = await createPayment(pool, body);
  const replay = await createPayment(pool, body);
  assert.deepEqual([replay.created, replay.payment], [false, first.payment]);

  await processDue(pool);
  const afterDone = await createPayment(pool, body);
  assert.deepEqual([afterDone.created, afterDone.payment.status, afterDone.payment.paymentId], [false, 'SUCCEEDED', first.payment.paymentId]);

  const { rows } = await pool.query('SELECT count(*)::int AS n FROM payments');
  assert.equal(rows[0].n, 1);
  assert.equal((await outboxRows(pool)).length, 1, 'one payment-succeeded, not one per request');
});

test('20 identical requests at the same moment -> exactly one payment created', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody();
  const results = await Promise.all(Array.from({ length: 20 }, () => createPayment(pool, body)));
  assert.equal(results.filter((r) => r.created).length, 1);
  assert.equal(new Set(results.map((r) => r.payment.paymentId)).size, 1);
  await processDue(pool);
  assert.equal((await outboxRows(pool)).length, 1);
});

test('key reused with different details, or a second key for the same hold -> 409, nothing charged twice', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody();
  await createPayment(pool, body);
  await rejects(createPayment(pool, { ...body, amountCents: 1 }), 409, 'idempotency_key_reused');
  await rejects(createPayment(pool, { ...paymentBody(), idempotencyKey: body.idempotencyKey }), 409, 'idempotency_key_reused');
  await rejects(createPayment(pool, { ...body, idempotencyKey: 'another-key' }), 409, 'payment_exists_for_hold');
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM payments');
  assert.equal(rows[0].n, 1);
});

test('bad input -> 400 with every problem listed; missing paymentMethod is rejected, not defaulted', async (t) => {
  if (skipIfNoPg(t)) return;
  await rejects(createPayment(pool, paymentBody({ paymentMethod: undefined })), 400, 'bad_request');
  await rejects(createPayment(pool, paymentBody({ holdId: 'h1' })), 400, 'bad_request');
  await rejects(createPayment(pool, paymentBody({ amountCents: 0 })), 400, 'bad_request');
  await rejects(createPayment(pool, paymentBody({ amountCents: 10.5 })), 400, 'bad_request');
  await rejects(createPayment(pool, paymentBody({ deadline: 'soon' })), 400, 'bad_request');
  await assert.rejects(createPayment(pool, {}), /holdId.*userId.*amountCents.*paymentMethod.*idempotencyKey.*deadline/);
});

test('forced failures: tok_chargeDeclined, unknown card, and PAYMENT_FAILURE_RATE (no retries left) -> payment-failed with a reason', async (t) => {
  if (skipIfNoPg(t)) return;
  const declined = paymentBody({ paymentMethod: 'tok_chargeDeclined' });
  const unknown = paymentBody({ paymentMethod: 'tok_mastercard' });
  const unlucky = paymentBody({ paymentMethod: 'tok_visa' });
  for (const b of [declined, unknown, unlucky]) await createPayment(pool, b);

  await processDue(pool, { failureRate: 1, maxAttempts: 1 });

  const reasons = Object.fromEntries((await outboxRows(pool)).map((r) => {
    assertContractEvent(r, 'payment-failed');
    return [r.payload.holdId, r.payload.reason];
  }));
  assert.deepEqual(reasons, {
    [declined.holdId]: REASONS.DECLINED,
    [unknown.holdId]: REASONS.INVALID_METHOD,
    [unlucky.holdId]: REASONS.PROCESSOR_ERROR,
  });
  assert.equal((await paymentRow(pool, unlucky.holdId)).failure_reason, 'processor_error');
});

test('PAYMENT_LATENCY_MS: a payment is not finished before its processing time is over', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody();
  await createPayment(pool, body);
  assert.deepEqual(await processDue(pool, { latencyMs: 600 }), [], 'too early');
  const done = await until(async () => (await processDue(pool, { latencyMs: 600 }))[0]);
  assert.equal(done.status, 'SUCCEEDED');
  assert.ok(done.ageMs >= 600, `finished after ${done.ageMs}ms`);
});

test('tok_slow + saga timeout: cancel wins, no event is written, a second cancel says the same', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody({ paymentMethod: 'tok_slow' });
  await createPayment(pool, body);
  assert.deepEqual(await processDue(pool), [], 'tok_slow never finishes before its deadline');

  const first = await cancelPayment(pool, body.holdId);
  assert.deepEqual([first.cancelled, first.payment.status, first.payment.failureReason], [true, 'CANCELLED', 'cancelled']);
  const again = await cancelPayment(pool, body.holdId);
  assert.deepEqual([again.cancelled, again.payment.status], [false, 'CANCELLED']);

  assert.deepEqual(await processDue(pool, { timeoutGraceMs: 0 }), [], 'a cancelled payment is never finished');
  assert.deepEqual(await outboxRows(pool), [], 'saga releases the hold; inventory-released tells the user');
});

test('tok_lateSuccess: succeeds just before the deadline; the saga cancel after it gets SUCCEEDED (confirm)', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody({ paymentMethod: 'tok_lateSuccess', deadline: new Date(Date.now() + 1500).toISOString() });
  await createPayment(pool, body);
  const cfg = { lateSuccessMarginMs: 500 };
  assert.deepEqual(await processDue(pool, cfg), [], 'not before deadline - margin');
  const done = await until(async () => (await processDue(pool, cfg))[0]);
  assert.equal(done.status, 'SUCCEEDED');
  assert.ok(Date.now() < Date.parse(body.deadline), 'finished before the deadline');

  await sleep(Date.parse(body.deadline) - Date.now() + 50); // the saga's timer fires at the deadline
  const cancel = await cancelPayment(pool, body.holdId);
  assert.deepEqual([cancel.cancelled, cancel.payment.status], [false, 'SUCCEEDED'], 'too late to cancel: saga confirms');
  assert.equal((await outboxRows(pool)).length, 1);
});

test('worker and cancel racing for the same payment: exactly one wins, every time', async (t) => {
  if (skipIfNoPg(t)) return;
  for (let i = 0; i < 15; i++) {
    const body = paymentBody();
    await createPayment(pool, body);
    const [done, cancel] = await Promise.all([processDue(pool), cancelPayment(pool, body.holdId)]);
    const row = await paymentRow(pool, body.holdId);
    const events = (await outboxRows(pool)).filter((r) => r.key === body.holdId);
    if (cancel.cancelled) {
      assert.deepEqual([row.status, events.length, done.length], ['CANCELLED', 0, 0]);
    } else {
      assert.deepEqual([row.status, cancel.payment.status, events.length], ['SUCCEEDED', 'SUCCEEDED', 1]);
    }
  }
});

test('never charged after the deadline: a deadline already passed -> 422 and nothing stored', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody({ deadline: new Date(Date.now() - 1000).toISOString() });
  await rejects(createPayment(pool, body), 422, 'deadline_passed');
  assert.equal(await paymentRow(pool, body.holdId), undefined);
  await rejects(cancelPayment(pool, body.holdId), 404, 'payment_not_found');
});

test('worker was down past the deadline: the payment fails (deadline_exceeded) instead of charging late', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody({ deadline: new Date(Date.now() + 300).toISOString() });
  await createPayment(pool, body);
  await sleep(400); // worker "down" until after the deadline
  assert.deepEqual(await processDue(pool, { timeoutGraceMs: 10000 }), [], 'inside the grace period the saga cancel decides');
  const [done] = await processDue(pool, { timeoutGraceMs: 0 });
  assert.deepEqual([done.status, done.reason], ['FAILED', 'deadline_exceeded']);
  const [event] = await outboxRows(pool);
  assertContractEvent(event, 'payment-failed');
  assert.equal(event.payload.reason, 'deadline_exceeded');
});

test('crash halfway through a batch: everything rolls back, the next run finishes each payment once', async (t) => {
  if (skipIfNoPg(t)) return;
  const bodies = Array.from({ length: 5 }, () => paymentBody());
  for (const b of bodies) await createPayment(pool, b);

  await assert.rejects(processDue(failOnOutboxInsert(pool, 3)), /simulated crash/);
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM payments WHERE status = 'PROCESSING'");
  assert.equal(rows[0].n, 5, 'no payment marked without its event');
  assert.deepEqual(await outboxRows(pool), []);

  const done = await processDue(pool);
  assert.equal(done.length, 5);
  const events = await outboxRows(pool);
  assert.deepEqual(events.map((e) => e.key).sort(), bodies.map((b) => b.holdId).sort(), 'one event per payment');
});

test('two workers at once (e.g. two replicas) never finish the same payment twice', async (t) => {
  if (skipIfNoPg(t)) return;
  for (let i = 0; i < 30; i++) await createPayment(pool, paymentBody());
  const results = await Promise.all([processDue(pool, { batchSize: 7 }), processDue(pool, { batchSize: 7 }), processDue(pool, { batchSize: 7 })]);
  await until(async () => (await processDue(pool, { batchSize: 7 })).length === 0);
  const events = await outboxRows(pool);
  assert.equal(events.length, 30);
  assert.equal(new Set(events.map((e) => e.key)).size, 30);
  assert.ok(results.flat().length <= 21);
});

test('get and cancel for a hold with no payment -> 404', async (t) => {
  if (skipIfNoPg(t)) return;
  await rejects(getPayment(pool, '00000000-0000-0000-0000-000000000000'), 404, 'payment_not_found');
  await rejects(getPayment(pool, 'not-a-uuid'), 404, 'payment_not_found');
  await rejects(cancelPayment(pool, '00000000-0000-0000-0000-000000000000'), 404, 'payment_not_found');
});

// --- Processor retries (gap 1): processor_error is temporary, retried with backoff inside the deadline ---------

/** random() answers in order: < failureRate = processor_error, otherwise success. */
const answers = (...values) => () => values.shift() ?? 0.99;
const fast = { failureRate: 0.5, retryBaseMs: 20, retryCapMs: 40, retryMarginMs: 1000, jitter: () => 1 };

test('processor_error then success -> retried, still PROCESSING meanwhile, one payment-succeeded, charged once', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody();
  await createPayment(pool, body);
  const retries = [];
  const random = answers(0.1, 0.9); // first try errors, second succeeds

  assert.deepEqual(await processDue(pool, { ...fast, random, onRetry: (r) => retries.push(r) }), [], 'not finished: retry scheduled');
  assert.deepEqual(retries.map((r) => [r.holdId, r.attempt]), [[body.holdId, 1]]);
  const waiting = await paymentRow(pool, body.holdId);
  assert.deepEqual([waiting.status, waiting.attempts], ['PROCESSING', 1]);
  assert.ok(waiting.retry_at, 'next try time is stored in the table, not in memory');
  assert.deepEqual(await outboxRows(pool), [], 'no event while retrying: the saga just keeps waiting');

  const done = await until(async () => (await processDue(pool, { ...fast, random }))[0]);
  assert.deepEqual([done.status, done.attempts], ['SUCCEEDED', 2]);
  const events = await outboxRows(pool);
  assert.deepEqual(events.map((e) => e.topic), ['payment-succeeded']);
  assertContractEvent(events[0], 'payment-succeeded');
});

test('processor_error on every try -> gives up after PAYMENT_MAX_ATTEMPTS with one payment-failed (processor_error)', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody();
  await createPayment(pool, body);
  const retries = [];
  const cfg = { ...fast, failureRate: 1, maxAttempts: 3, onRetry: (r) => retries.push(r.attempt) };

  const done = await until(async () => (await processDue(pool, cfg))[0]);
  assert.deepEqual([done.status, done.reason, done.attempts], ['FAILED', 'processor_error', 3]);
  assert.deepEqual(retries, [1, 2], 'two retries after the first try');
  const events = await outboxRows(pool);
  assert.deepEqual(events.map((e) => [e.topic, e.payload.reason]), [['payment-failed', 'processor_error']]);
  assertContractEvent(events[0], 'payment-failed');
});

test('backoff grows and is jittered: retry waits are about base, 2x base, ... and spread out by jitter', async (t) => {
  if (skipIfNoPg(t)) return;
  const waits = {};
  for (const [label, jitter] of [['min', () => 0], ['max', () => 1]]) {
    const body = paymentBody();
    await createPayment(pool, body);
    const seen = [];
    await until(async () => (await processDue(pool, {
      failureRate: 1, maxAttempts: 3, retryBaseMs: 40, retryCapMs: 1000, retryMarginMs: 0, jitter, onRetry: (r) => seen.push(r.retryInMs),
    }))[0], 5000, 10);
    waits[label] = seen;
  }
  // Equal jitter: half of base*2^(n-1) fixed, plus a random half -> try 1 waits 20..40ms, try 2 waits 40..80ms.
  assert.deepEqual(waits, { min: [20, 40], max: [40, 80] });
});

test('not enough time before the deadline for another try -> fails now instead of racing the saga cancel', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody({ deadline: new Date(Date.now() + 1500).toISOString() });
  await createPayment(pool, body);
  const retries = [];
  // Next try would land 1000ms from now, but the deadline minus the 1000ms margin is only ~500ms away.
  const [done] = await processDue(pool, { failureRate: 1, retryBaseMs: 1000, retryCapMs: 1000, retryMarginMs: 1000, jitter: () => 1, onRetry: (r) => retries.push(r) });
  assert.deepEqual([done.status, done.reason, done.attempts], ['FAILED', 'processor_error', 1]);
  assert.deepEqual(retries, []);
});

test('restart while waiting for a retry: the wait is in the table, so a fresh worker retries on time (not early)', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody();
  await createPayment(pool, body);
  const cfg = { failureRate: 0.5, retryBaseMs: 400, retryCapMs: 400, jitter: () => 1 };
  await processDue(pool, { ...cfg, random: answers(0.1) }); // error -> retry in ~400ms
  // "Restart": nothing from that worker is kept; every later call only sees the database.
  assert.deepEqual(await processDue(pool, { ...cfg, random: answers(0.9) }), [], 'never retried before retry_at');
  await sleep(450);
  const [done] = await processDue(pool, { ...cfg, random: answers(0.9) });
  assert.deepEqual([done.status, done.attempts], ['SUCCEEDED', 2]);
});

test('only processor_error is retried: a declined card fails on the first try', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody({ paymentMethod: 'tok_chargeDeclined' });
  await createPayment(pool, body);
  const retries = [];
  const [done] = await processDue(pool, { ...fast, failureRate: 1, onRetry: (r) => retries.push(r) });
  assert.deepEqual([done.status, done.reason, done.attempts], ['FAILED', 'card_declined', 1]);
  assert.deepEqual(retries, []);
});

test('saga cancel while a retry is waiting: cancel wins, the retry never runs, no event', async (t) => {
  if (skipIfNoPg(t)) return;
  const body = paymentBody();
  await createPayment(pool, body);
  await processDue(pool, { ...fast, random: answers(0.1) });
  const { cancelled, payment } = await cancelPayment(pool, body.holdId);
  assert.deepEqual([cancelled, payment.status], [true, 'CANCELLED']);
  await sleep(60);
  assert.deepEqual(await processDue(pool, { ...fast, random: answers(0.9) }), []);
  assert.deepEqual(await outboxRows(pool), []);
});
