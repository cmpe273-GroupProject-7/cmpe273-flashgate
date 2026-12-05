import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateEnvelope } from '@flashgate/common';
import { runDue, readConfig, backoffMs, releaseReasonFor, paymentKey, RESULTS, createChargeLimiter } from '../src/saga.js';
import {
  tryIsolatedPool, fakePayment, fakeInventory, startBooking, deliver, state, outboxRows, makeDue, sleep, DATABASE_URL,
} from './helpers.js';

let pool;
let payment;
let inventory;
before(async () => {
  pool = await tryIsolatedPool();
  payment = await fakePayment();
  inventory = await fakeInventory();
});
after(async () => {
  await payment?.close();
  await inventory?.close();
  await pool?.dispose();
});
beforeEach(async () => {
  await pool?.query('TRUNCATE saga_state, outbox');
  Object.assign(payment, { down: false, outcome: null, forget: false, calls: [] });
  payment.payments.clear();
  Object.assign(inventory, { down: false, calls: [] });
  inventory.holds.clear();
});

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };

const CONFIG = { ...readConfig({}), paymentTimeoutMs: 60000, retryBaseMs: 50, retryCapMs: 200 };
const results = [];
/** One worker pass with the fakes (like one tick of the running saga). */
const pass = (opts = {}) => runDue({
  pool, payment: payment.client, inventory: inventory.client, config: { ...CONFIG, ...opts.config },
  onResult: (r) => results.push(r), ...opts,
});
/** Run passes until the hold reaches a final status (or give up). */
async function settle(holdId, { maxPasses = 20 } = {}) {
  for (let i = 0; i < maxPasses; i++) {
    const s = await state(pool, holdId);
    if (s.status === 'CONFIRMED' || s.status === 'RELEASED') return s;
    await makeDue(pool, holdId);
    await pass();
  }
  return state(pool, holdId);
}

function assertBookingConfirmed(row, holdId) {
  const schema = JSON.parse(readFileSync(new URL('../../../contracts/events/booking-confirmed.json', import.meta.url), 'utf8'));
  validateEnvelope({ eventId: row.event_id, type: row.topic, version: 1, occurredAt: row.created_at.toISOString(), aggregateId: row.key, payload: row.payload });
  assert.equal(row.topic, 'booking-confirmed');
  assert.equal(row.key, holdId);
  for (const f of schema.properties.payload.required) assert.ok(f in row.payload, `booking-confirmed payload missing ${f}`);
}

test('helpers: backoff, release reasons, scoped payment key, config', () => {
  assert.equal(backoffMs(1, { retryBaseMs: 100, random: () => 0 }), 50);
  assert.equal(backoffMs(10, { retryBaseMs: 100, retryCapMs: 1000, random: () => 1 }), 1000);
  assert.equal(releaseReasonFor('card_declined'), 'PAYMENT_FAILED');
  assert.equal(releaseReasonFor('processor_error'), 'PAYMENT_FAILED');
  assert.equal(releaseReasonFor('deadline_exceeded'), 'PAYMENT_TIMEOUT');
  assert.equal(releaseReasonFor('cancelled'), 'PAYMENT_TIMEOUT');
  assert.equal(paymentKey('h1', 'k'), 'h1:k');
  assert.equal(readConfig({}).paymentTimeoutMs, 60000);
  assert.equal(readConfig({}).maxChargeAgeMs, 15 * 60 * 1000);
  assert.equal(readConfig({}).chargeRatePerSec, 20);
  assert.throws(() => readConfig({ SAGA_PAYMENT_TIMEOUT_MS: 'soon' }), /SAGA_PAYMENT_TIMEOUT_MS/);
});

test('happy path: charge sent with the hold-scoped key -> payment-succeeded -> confirmed + one booking-confirmed', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool, { idempotencyKey: 'abc' });
  assert.equal((await state(pool, hold.holdId)).status, 'PAYMENT_PENDING');

  await pass(); // sends the charge
  const charged = payment.payments.get(hold.holdId);
  assert.equal(charged.idempotencyKey, `${hold.holdId}:abc`, 'client key scoped to the hold');
  assert.equal(charged.paymentMethod, 'tok_visa');
  const s1 = await state(pool, hold.holdId);
  assert.ok(s1.payment_deadline, 'deadline saved once payment accepted the charge');
  const ms = s1.payment_deadline - Date.now();
  assert.ok(ms > 55000 && ms <= 61000, `deadline about 60s after the charge, got ${ms}`);
  assert.deepEqual(await pass(), [], 'nothing to do until the result or the deadline');

  await deliver(pool, 'payment-succeeded', { holdId: hold.holdId, paymentId: charged.paymentId, amountCents: 10000, userId: 'maya' });
  await pass();

  const s2 = await state(pool, hold.holdId);
  assert.equal(s2.status, 'CONFIRMED');
  assert.equal(inventory.holds.get(hold.holdId).paymentId, charged.paymentId, 'paymentId passed to inventory confirm');
  const events = await outboxRows(pool);
  assert.equal(events.length, 1);
  assertBookingConfirmed(events[0], hold.holdId);
  assert.deepEqual(events[0].payload, { holdId: hold.holdId, eventId: 'evt-demo-1', userId: 'maya', ticketIds: ['101', '102'], paymentId: charged.paymentId });
});

test('card declined -> payment-failed -> released with PAYMENT_FAILED, no booking-confirmed', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool, { paymentMethod: 'tok_chargeDeclined' });
  await pass();
  await deliver(pool, 'payment-failed', { holdId: hold.holdId, reason: 'card_declined', userId: 'maya' });
  await pass();
  assert.equal((await state(pool, hold.holdId)).status, 'RELEASED');
  assert.equal(inventory.holds.get(hold.holdId).reason, 'PAYMENT_FAILED');
  assert.deepEqual(await outboxRows(pool), []);
});

test('timeout (tok_slow): at the deadline the saga cancels first, cancel wins -> released with PAYMENT_TIMEOUT', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool, { paymentMethod: 'tok_slow' });
  await pass({ config: { paymentTimeoutMs: 300 } });
  assert.deepEqual(await pass(), [], 'not before the deadline');
  await sleep(350);
  const [step] = await pass();
  assert.equal(step.step, 'cancel');
  await pass();
  const s = await state(pool, hold.holdId);
  assert.equal(s.status, 'RELEASED');
  assert.equal(inventory.holds.get(hold.holdId).reason, 'PAYMENT_TIMEOUT');
  assert.ok(payment.calls.includes(`POST /payments/${hold.holdId}/cancel`));
});

test('timeout but payment already succeeded (tok_lateSuccess): cancel answers SUCCEEDED -> confirmed', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool, { paymentMethod: 'tok_lateSuccess' });
  await pass({ config: { paymentTimeoutMs: 200 } });
  payment.outcome = { status: 'SUCCEEDED' };
  await sleep(250);
  const s = await settle(hold.holdId);
  assert.equal(s.status, 'CONFIRMED');
  assert.equal((await outboxRows(pool)).length, 1);
});

test('cancel answers 404 (charge never reached payment): the saga sends the charge, it does NOT release', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  payment.forget = true; // payment "loses" the first charge (as if we crashed mid-call)
  await pass({ config: { paymentTimeoutMs: 100 } });
  await sleep(150);
  const [step] = await pass();
  assert.deepEqual([step.step, step.result], ['cancel', 'charge_missing_resend']);
  const s = await state(pool, hold.holdId);
  assert.deepEqual([s.status, s.payment_deadline, s.outcome], ['PAYMENT_PENDING', null, null], 'still the user\'s seats');
  assert.equal(inventory.calls.length, 0, 'nothing released');

  payment.forget = false;
  await pass(); // re-sends the charge
  assert.ok(payment.payments.has(hold.holdId));
  assert.ok((await state(pool, hold.holdId)).payment_deadline);
});

test('payment service down: retried with backoff for as long as it takes, never released; then proceeds', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  payment.down = true;
  for (let i = 0; i < 8; i++) { await makeDue(pool, hold.holdId); await pass(); }
  const s = await state(pool, hold.holdId);
  assert.deepEqual([s.status, s.outcome, s.attempts], ['PAYMENT_PENDING', null, 8], 'more retries than the DLQ limit, still waiting');
  assert.match(s.last_error, /charge: .*503/);
  assert.ok(s.next_attempt_at > new Date(), 'next try scheduled in the future (backoff)');
  assert.equal(inventory.calls.length, 0, 'nothing released because of our outage');

  payment.down = false;
  await makeDue(pool, hold.holdId);
  await pass();
  const after = await state(pool, hold.holdId);
  assert.ok(after.payment_deadline, 'charge accepted once payment is back');
  assert.deepEqual([after.attempts, after.last_error], [0, null]);
});

test('inventory down when confirming: retried; confirms once and writes one booking-confirmed', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  await pass();
  await deliver(pool, 'payment-succeeded', { holdId: hold.holdId, paymentId: 'pay_x', amountCents: 10000 });
  inventory.down = true;
  for (let i = 0; i < 3; i++) { await makeDue(pool, hold.holdId); await pass(); }
  assert.equal((await state(pool, hold.holdId)).status, 'PAYMENT_PENDING');
  inventory.down = false;
  const s = await settle(hold.holdId);
  assert.equal(s.status, 'CONFIRMED');
  assert.equal((await outboxRows(pool)).length, 1);
});

test('duplicates: repeated events and repeated steps never confirm twice or emit twice', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  await deliver(pool, 'payment-requested', { holdId: hold.holdId, eventId: 'evt-demo-1', userId: 'maya', amountCents: 10000, paymentMethod: 'tok_visa', idempotencyKey: 'client-key-1' });
  await pass();
  await pass();
  assert.equal(payment.payments.size, 1);

  const ok = { holdId: hold.holdId, paymentId: 'pay_x', amountCents: 10000 };
  assert.equal(await deliver(pool, 'payment-succeeded', ok), 'decided');
  assert.equal(await deliver(pool, 'payment-succeeded', ok), 'ignored');
  await pass();
  await makeDue(pool, hold.holdId).then(() => pass());
  assert.equal(await deliver(pool, 'payment-succeeded', ok), 'ignored', 'after the booking finished');
  assert.equal(await deliver(pool, 'payment-failed', { holdId: hold.holdId, reason: 'card_declined' }), 'ignored', 'a later failure cannot undo a confirm');
  assert.equal(await deliver(pool, 'payment-requested', { holdId: hold.holdId, eventId: 'evt-demo-1', userId: 'maya', amountCents: 1, paymentMethod: 'tok_visa', idempotencyKey: 'other' }), 'ignored');
  assert.equal((await state(pool, hold.holdId)).status, 'CONFIRMED');
  assert.equal((await outboxRows(pool)).length, 1);
});

test('a lost answer: charge accepted but the saga crashed before saving -> retry with the same key, charged once', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  // Simulate: payment got the charge, but saga_state was never updated (crash right after the HTTP call).
  const key = paymentKey(hold.holdId, 'client-key-1');
  payment.payments.set(hold.holdId, { paymentId: 'pay_first', holdId: hold.holdId, status: 'PROCESSING', deadline: new Date(Date.now() + 60000).toISOString(), idempotencyKey: key });
  await pass();
  assert.equal(payment.payments.size, 1);
  const s = await state(pool, hold.holdId);
  assert.equal(s.payment_id, 'pay_first', 'adopted the existing payment');
});

test('replay finds the payment already finished (its event was lost): the saga decides from the replay', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  const key = paymentKey(hold.holdId, 'client-key-1');
  payment.payments.set(hold.holdId, { paymentId: 'pay_done', holdId: hold.holdId, status: 'SUCCEEDED', deadline: new Date().toISOString(), idempotencyKey: key });
  const s = await settle(hold.holdId);
  assert.equal(s.status, 'CONFIRMED');
});

test('two saga copies running the worker at once: every booking finished once, one event each', async (t) => {
  if (skipIfNoPg(t)) return;
  const holds = [];
  for (let i = 0; i < 12; i++) holds.push(await startBooking(pool, { idempotencyKey: `k${i}` }));
  await Promise.all([pass({ batchSize: 5 }), pass({ batchSize: 5 }), pass({ batchSize: 5 })]);
  for (const h of holds) { await makeDue(pool, h.holdId); }
  await Promise.all([pass(), pass()]);
  assert.equal(payment.payments.size, 12, 'one charge per booking');
  for (const h of holds) await deliver(pool, 'payment-succeeded', { holdId: h.holdId, paymentId: `pay_${h.holdId}`, amountCents: 10000 });
  await Promise.all([pass({ batchSize: 4 }), pass({ batchSize: 4 }), pass({ batchSize: 4 })]);
  for (const h of holds) await settle(h.holdId);
  const events = await outboxRows(pool);
  assert.equal(events.length, 12);
  assert.equal(new Set(events.map((e) => e.key)).size, 12);
});

test('a copy that dies mid-step: its rows come back after the lease and another copy finishes them', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  // Copy A claims the row (lease) and "dies" without doing the step.
  await pool.query("UPDATE saga_state SET next_attempt_at = now() + interval '300 milliseconds' WHERE hold_id = $1", [hold.holdId]);
  assert.deepEqual(await pass(), [], 'copy B must not touch a leased row');
  await sleep(350);
  const [step] = await pass();
  assert.equal(step.step, 'charge', 'lease expired: copy B does the step');
});

test('paid but inventory refuses confirm (seats gone): flagged as an anomaly, not silently confirmed', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  await pass();
  inventory.holds.set(hold.holdId, { holdId: hold.holdId, status: 'RELEASED', ticketIds: [] });
  await deliver(pool, 'payment-succeeded', { holdId: hold.holdId, paymentId: 'pay_x', amountCents: 10000 });
  results.length = 0;
  await pass();
  const s = await state(pool, hold.holdId);
  assert.equal(s.status, 'RELEASED');
  assert.match(s.last_error, /paid but inventory refused confirm/);
  assert.deepEqual(results, [RESULTS.ANOMALY]);
  assert.deepEqual(await outboxRows(pool), []);
});

test('payment failed but the seats were confirmed outside the saga: anomaly, mirrors inventory, no booking-confirmed', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  await pass();
  // Someone confirmed the seats directly in inventory (not the saga), then our charge is declined.
  inventory.holds.set(hold.holdId, { holdId: hold.holdId, eventId: 'evt-demo-1', userId: 'maya', status: 'CONFIRMED', ticketIds: ['101', '102'] });
  await deliver(pool, 'payment-failed', { holdId: hold.holdId, reason: 'card_declined' });
  results.length = 0;
  await pass();
  const s = await state(pool, hold.holdId);
  assert.equal(s.status, 'CONFIRMED', 'saga_state agrees with inventory (rule: saga and hold agree)');
  assert.equal(s.outcome, 'RELEASE', 'our own decision is kept for the review');
  assert.match(s.last_error, /confirmed without our payment/);
  assert.deepEqual(results, [RESULTS.ANOMALY], 'counted as an anomaly, so the SagaAnomaly alert fires');
  assert.deepEqual(await outboxRows(pool), [], 'no booking-confirmed: the user has not paid');
});

test('payment-requested before booking-created (or without it): still works, ticket ids come from inventory', async (t) => {
  if (skipIfNoPg(t)) return;
  const holdId = (await import('node:crypto')).randomUUID();
  await deliver(pool, 'payment-requested', { holdId, eventId: 'evt-demo-1', userId: 'maya', amountCents: 5000, paymentMethod: 'tok_visa', idempotencyKey: 'k' });
  await deliver(pool, 'booking-created', { holdId, eventId: 'evt-demo-1', userId: 'maya', ticketIds: ['7'], amountCents: 5000, expiresAt: new Date().toISOString() });
  const s0 = await state(pool, holdId);
  assert.deepEqual([s0.status, s0.ticket_ids], ['PAYMENT_PENDING', ['7']], 'booking-created fills ticket ids without resetting progress');
  await pass();
  await deliver(pool, 'payment-succeeded', { holdId, paymentId: 'pay_y', amountCents: 5000 });
  const s = await settle(holdId);
  assert.equal(s.status, 'CONFIRMED');
});

test('woken before the deadline (e.g. a lease ended): never cancels early, sleeps until the deadline', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool, { paymentMethod: 'tok_slow' });
  await pass();
  await makeDue(pool, hold.holdId);
  const [step] = await pass();
  assert.deepEqual([step.step, step.result], ['cancel', 'not_yet']);
  const s = await state(pool, hold.holdId);
  assert.equal(s.status, 'PAYMENT_PENDING');
  assert.equal(s.next_attempt_at.getTime(), s.payment_deadline.getTime(), 'next wake-up = the deadline');
  assert.ok(!payment.calls.some((c) => c.endsWith('/cancel')), 'payment never asked to cancel');
});

// Holds released before any payment (inventory's expiry worker, or the user cancelling).
const created = (holdId) => ({ holdId, eventId: 'evt-demo-1', userId: 'maya', ticketIds: ['101', '102'], amountCents: 10000, expiresAt: new Date().toISOString() });
const released = (holdId, reason) => ({ holdId, eventId: 'evt-demo-1', userId: 'maya', ticketIds: ['101', '102'], reason });

test('hold expires without payment: saga_state goes HELD -> RELEASED (EXPIRED); nothing sent, a late Pay is ignored', async (t) => {
  if (skipIfNoPg(t)) return;
  const holdId = (await import('node:crypto')).randomUUID();
  await deliver(pool, 'booking-created', created(holdId));
  assert.equal(await deliver(pool, 'inventory-released', released(holdId, 'EXPIRED')), RESULTS.RELEASED_EXPIRED);
  const s = await state(pool, holdId);
  assert.deepEqual([s.status, s.release_reason, s.next_attempt_at], ['RELEASED', 'EXPIRED', null]);
  await pass();
  assert.equal(payment.calls.length + inventory.calls.length, 0, 'the worker has nothing to do');
  assert.equal((await outboxRows(pool)).length, 0, 'no saga event');
  assert.equal(await deliver(pool, 'payment-requested', { holdId, eventId: 'evt-demo-1', userId: 'maya', amountCents: 10000, paymentMethod: 'tok_visa', idempotencyKey: 'k' }), 'ignored');
  assert.equal(await deliver(pool, 'inventory-released', released(holdId, 'EXPIRED')), 'ignored', 'a repeat changes nothing');
  assert.equal((await state(pool, holdId)).status, 'RELEASED');
});

test('the release arrives BEFORE booking-created (topics are not ordered): stays RELEASED, never HELD again', async (t) => {
  if (skipIfNoPg(t)) return;
  const holdId = (await import('node:crypto')).randomUUID();
  assert.equal(await deliver(pool, 'inventory-released', released(holdId, 'CANCELLED')), RESULTS.RELEASED_CANCELLED);
  await deliver(pool, 'booking-created', created(holdId));
  const s = await state(pool, holdId);
  assert.deepEqual([s.status, s.release_reason, s.user_id, s.ticket_ids], ['RELEASED', 'CANCELLED', 'maya', ['101', '102']]);
});

test('a release while the saga handles the payment is left to the saga: it still charges and decides once', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  assert.equal(await deliver(pool, 'inventory-released', released(hold.holdId, 'EXPIRED')), 'ignored', 'unexpected; not acted on');
  assert.equal((await state(pool, hold.holdId)).status, 'PAYMENT_PENDING');
  await pass();
  assert.equal(payment.payments.size, 1, 'charge still sent');
  await deliver(pool, 'payment-failed', { holdId: hold.holdId, reason: 'card_declined' });
  const s = await settle(hold.holdId);
  assert.deepEqual([s.status, s.release_reason], ['RELEASED', 'PAYMENT_FAILED']);
  // The echo of the saga's own release (reason PAYMENT_FAILED) changes nothing.
  assert.equal(await deliver(pool, 'inventory-released', released(hold.holdId, 'PAYMENT_FAILED')), 'ignored');
  assert.equal((await state(pool, hold.holdId)).release_reason, 'PAYMENT_FAILED');
});

// ---- 2.3: no charge long after checkout, and no stampede on the payment provider ----
const ageBooking = (holdId, minutes) => pool.query(`UPDATE saga_state SET created_at = now() - make_interval(mins => $2) WHERE hold_id = $1`, [holdId, minutes]);

test('payment down longer than the max charge age: no new charge, seats kept while payment is unreachable, released once it answers', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  payment.down = true;
  await pass();
  await ageBooking(hold.holdId, 20); // the booking started 20 min ago; the charge never got through
  await makeDue(pool, hold.holdId);
  await pass();
  const waiting = await state(pool, hold.holdId);
  assert.deepEqual([waiting.status, waiting.outcome], ['PAYMENT_PENDING', null], 'payment unreachable: cannot ask it, so keep the seats');
  assert.match(waiting.last_error, /giveUp: .*503/);
  const charges = payment.calls.filter((c) => c === 'POST /payments').length;

  payment.down = false;
  const s = await settle(hold.holdId);
  assert.deepEqual([s.status, s.release_reason], ['RELEASED', 'PAYMENT_TIMEOUT']);
  assert.equal(payment.calls.filter((c) => c === 'POST /payments').length, charges, 'no new charge after the max age');
  assert.equal(payment.payments.size, 0, 'never charged');
  assert.ok(results.includes(RESULTS.RELEASED_TIMEOUT));
});

test('max age reached but a lost charge had succeeded: the saga confirms, never releases a paid booking', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  // The charge reached payment and succeeded, but its answer (and event) never reached the saga.
  payment.payments.set(hold.holdId, { paymentId: 'pay_lost', holdId: hold.holdId, status: 'SUCCEEDED', idempotencyKey: paymentKey(hold.holdId, 'client-key-1') });
  await ageBooking(hold.holdId, 20);
  const s = await settle(hold.holdId);
  assert.deepEqual([s.status, s.payment_id], ['CONFIRMED', 'pay_lost']);
  assert.equal((await outboxRows(pool)).filter((r) => r.topic === 'booking-confirmed').length, 1);
});

test('a charge within the max age is sent normally (the give-up only applies to old bookings)', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  await ageBooking(hold.holdId, 10);
  await pass();
  assert.ok((await state(pool, hold.holdId)).payment_deadline, 'charge sent');
});

test('rate limit: a backlog of charges goes out at most N per second per copy; the rest wait for the next pass, no attempt counted', async (t) => {
  if (skipIfNoPg(t)) return;
  const holds = [];
  for (let i = 0; i < 12; i++) holds.push(await startBooking(pool, { idempotencyKey: `k-${i}` }));
  let clock = 0;
  const limiter = createChargeLimiter(5, () => clock);
  const first = await pass({ limiter, batchSize: 20 });
  assert.equal(first.filter((r) => r.result === 'charge_sent').length, 5);
  assert.equal(first.filter((r) => r.result === 'charge_deferred').length, 7);
  const deferred = await pool.query(`SELECT attempts, next_attempt_at < now() + interval '2 seconds' AS soon FROM saga_state WHERE payment_deadline IS NULL`);
  assert.ok(deferred.rows.every((r) => r.attempts === 0 && r.soon), 'deferred, not penalised, and due again shortly');
  await sleep(300);
  clock += 1000; // one second later: 5 more tokens
  const second = await pass({ limiter, batchSize: 20 });
  assert.equal(second.filter((r) => r.result === 'charge_sent').length, 5);
  assert.equal(payment.payments.size, 10);
});

test('priority: bookings already decided (confirm) are finished before new charges', async (t) => {
  if (skipIfNoPg(t)) return;
  const paid = await startBooking(pool, { idempotencyKey: 'paid' });
  await pass();
  await deliver(pool, 'payment-succeeded', { holdId: paid.holdId, paymentId: 'pay_p', amountCents: 10000 });
  for (let i = 0; i < 5; i++) await startBooking(pool, { idempotencyKey: `new-${i}` });
  // The new charges have been due for longer than the confirm, so only the priority rule puts the confirm first.
  await pool.query(`UPDATE saga_state SET next_attempt_at = now() - interval '1 minute' WHERE hold_id <> $1`, [paid.holdId]);
  const r = await pass({ batchSize: 1 });
  assert.deepEqual(r.map((x) => [x.holdId, x.step]), [[paid.holdId, 'confirm']], 'the confirm goes first even with 5 newer charges due');
});
