import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  runDue, releaseSlots, readConfig, ensureAdmissionColumns, ADMISSION_COLUMNS, ADMISSION_RESULTS,
} from '../src/saga.js';
import {
  tryIsolatedPool, fakePayment, fakeInventory, fakeAdmission, startBooking, deliver, state, makeDue, sleep, DATABASE_URL,
} from './helpers.js';

// #117: once a booking is CONFIRMED or RELEASED, the saga frees the user's admission slot (POST /admission/release),
// so the next person in line is admitted now instead of when the slot times out.

let pool;
let payment;
let inventory;
let admission;
before(async () => {
  pool = await tryIsolatedPool();
  payment = await fakePayment();
  inventory = await fakeInventory();
  admission = await fakeAdmission();
});
after(async () => {
  await payment?.close();
  await inventory?.close();
  await admission?.close();
  await pool?.dispose();
});
beforeEach(async () => {
  await pool?.query('TRUNCATE saga_state, outbox');
  Object.assign(payment, { down: false, outcome: null, forget: false, calls: [] });
  payment.payments.clear();
  Object.assign(inventory, { down: false, calls: [] });
  inventory.holds.clear();
  Object.assign(admission, { down: false, calls: [] });
  admission.leases.clear();
});

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };

const CONFIG = { ...readConfig({}), retryBaseMs: 50, retryCapMs: 200 };
const pass = () => runDue({ pool, payment: payment.client, inventory: inventory.client, config: CONFIG });
const results = [];
const free = (config = {}) => releaseSlots({
  pool, admission: admission.client, config: { ...CONFIG, ...config }, onAdmissionResult: (r) => results.push(r),
});
const slot = (queueToken) => admission.leases.add(`evt-demo-1|${queueToken}`);

/** A paid, confirmed booking whose user holds an admission slot. */
async function confirmedBooking(queueToken = 'qt-maya') {
  slot(queueToken);
  const hold = await startBooking(pool, { queueToken });
  await pass(); // charge
  await deliver(pool, 'payment-succeeded', { holdId: hold.holdId, paymentId: 'pay_1', amountCents: 10000, userId: 'maya' });
  await pass(); // confirm
  assert.equal((await state(pool, hold.holdId)).status, 'CONFIRMED');
  return hold;
}

test('config: SAGA_ADMISSION_RELEASE_MAX_AGE_MS defaults to 15 min and is checked', () => {
  assert.equal(readConfig({}).admissionReleaseMaxAgeMs, 15 * 60 * 1000);
  assert.equal(readConfig({ SAGA_ADMISSION_RELEASE_MAX_AGE_MS: '60000' }).admissionReleaseMaxAgeMs, 60000);
  assert.throws(() => readConfig({ SAGA_ADMISSION_RELEASE_MAX_AGE_MS: 'never' }), /SAGA_ADMISSION_RELEASE_MAX_AGE_MS/);
});

test('booking confirmed: the slot is released once, with the event and queue token from booking-created', async (t) => {
  if (skipIfNoPg(t)) return;
  results.length = 0;
  const hold = await confirmedBooking('qt-maya');
  assert.equal((await state(pool, hold.holdId)).queue_token, 'qt-maya');

  const done = await free();
  assert.deepEqual(done, [{ holdId: hold.holdId, step: 'admission_release', result: ADMISSION_RESULTS.RELEASED }]);
  assert.deepEqual(admission.calls, [{ eventId: 'evt-demo-1', queueToken: 'qt-maya' }]);
  assert.equal(admission.leases.size, 0, 'the slot is free for the next person in line');
  assert.equal((await state(pool, hold.holdId)).admission_released, true);
  assert.deepEqual(results, ['released']);

  assert.deepEqual(await free(), [], 'nothing left to do');
  assert.equal(admission.calls.length, 1);
});

test('booking released (card declined) and hold expired (never paid): both free the slot', async (t) => {
  if (skipIfNoPg(t)) return;
  slot('qt-declined');
  const declined = await startBooking(pool, { queueToken: 'qt-declined', paymentMethod: 'tok_chargeDeclined' });
  await pass();
  await deliver(pool, 'payment-failed', { holdId: declined.holdId, reason: 'card_declined', userId: 'maya' });
  await pass();
  assert.equal((await state(pool, declined.holdId)).status, 'RELEASED');

  slot('qt-expired');
  const expiredId = '7b0e6a52-77a1-4c1e-9d55-3d1c2f0a9e01';
  await deliver(pool, 'booking-created', {
    holdId: expiredId, eventId: 'evt-demo-1', userId: 'ravi', ticketIds: ['201'], amountCents: 5000,
    expiresAt: new Date().toISOString(), queueToken: 'qt-expired',
  });
  await deliver(pool, 'inventory-released', { holdId: expiredId, eventId: 'evt-demo-1', userId: 'ravi', ticketIds: ['201'], reason: 'EXPIRED' });
  assert.equal((await state(pool, expiredId)).status, 'RELEASED');

  const done = await free();
  assert.equal(done.length, 2);
  assert.ok(done.every((d) => d.result === ADMISSION_RESULTS.RELEASED));
  assert.equal(admission.leases.size, 0);
});

test('a booking still in progress keeps its slot', async (t) => {
  if (skipIfNoPg(t)) return;
  slot('qt-held');
  slot('qt-paying');
  await deliver(pool, 'booking-created', {
    holdId: 'a1b2c3d4-0000-4000-8000-000000000001', eventId: 'evt-demo-1', userId: 'maya', ticketIds: ['1'],
    amountCents: 5000, expiresAt: new Date().toISOString(), queueToken: 'qt-held',
  });
  await startBooking(pool, { queueToken: 'qt-paying' });
  await pass(); // charge sent, waiting for the result
  assert.deepEqual(await free(), []);
  assert.deepEqual(admission.calls, []);
  assert.equal(admission.leases.size, 2);
});

test('booking-created without a queue token (older events): admission is never called', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool);
  await pass();
  await deliver(pool, 'payment-succeeded', { holdId: hold.holdId, paymentId: 'pay_1', amountCents: 10000, userId: 'maya' });
  await pass();
  assert.equal((await state(pool, hold.holdId)).queue_token, null);
  assert.deepEqual(await free(), []);
  assert.deepEqual(admission.calls, []);
});

test('booking-created arrives AFTER the hold expired: the token is saved, the row stays RELEASED, the slot is freed', async (t) => {
  if (skipIfNoPg(t)) return;
  slot('qt-late');
  const holdId = 'c0ffee00-0000-4000-8000-000000000002';
  await deliver(pool, 'inventory-released', { holdId, eventId: 'evt-demo-1', userId: 'maya', ticketIds: ['7'], reason: 'EXPIRED' });
  const before = await state(pool, holdId);
  await deliver(pool, 'booking-created', {
    holdId, eventId: 'evt-demo-1', userId: 'maya', ticketIds: ['7'], amountCents: 5000,
    expiresAt: new Date().toISOString(), queueToken: 'qt-late',
  });
  const after = await state(pool, holdId);
  assert.equal(after.status, 'RELEASED');
  assert.equal(after.queue_token, 'qt-late');
  assert.equal(after.updated_at.getTime(), before.updated_at.getTime(), 'a finished row is not touched otherwise');
  assert.equal((await free())[0].result, ADMISSION_RESULTS.RELEASED);
});

test('a redelivered booking-created changes nothing, and never replaces a saved token', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await startBooking(pool, { queueToken: 'qt-first' });
  const before = await state(pool, hold.holdId);
  await deliver(pool, 'booking-created', {
    ...hold, expiresAt: new Date().toISOString(), queueToken: 'qt-other',
  });
  const after = await state(pool, hold.holdId);
  assert.equal(after.queue_token, 'qt-first');
  assert.equal(after.updated_at.getTime(), before.updated_at.getTime(), 'stuck-booking age is not reset');
});

test('admission down: retried with backoff (no slot lost), then released once it answers', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await confirmedBooking('qt-retry');
  admission.down = true;
  const errors = [];
  const [first] = await releaseSlots({ pool, admission: admission.client, config: CONFIG, onStepError: (s) => errors.push(s) });
  assert.equal(first.result, 'retry');
  assert.deepEqual(errors, ['admission_release']);
  const s = await state(pool, hold.holdId);
  assert.equal(s.admission_attempts, 1);
  assert.equal(s.admission_released, false);
  assert.ok(s.admission_next_at > new Date(), 'waits before the next try');
  assert.deepEqual(await free(), [], 'not before its backoff');

  admission.down = false;
  await sleep(250); // backoff is at most retryCapMs (200 ms) here
  assert.equal((await free())[0].result, ADMISSION_RESULTS.RELEASED);
  assert.equal(admission.leases.size, 0);
});

test('a slot that timed out already is answered released:false and counted as already_free', async (t) => {
  if (skipIfNoPg(t)) return;
  await confirmedBooking('qt-gone');
  admission.leases.clear(); // the slot timed out before the booking finished
  assert.equal((await free())[0].result, ADMISSION_RESULTS.ALREADY_FREE);
  assert.deepEqual(await free(), [], 'done; not asked again');
});

test('an old booking is given up without calling admission (its slot has timed out by itself)', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await confirmedBooking('qt-old');
  admission.down = true; // even while admission is down, an old booking is not retried forever
  await pool.query(`UPDATE saga_state SET created_at = now() - interval '16 minutes' WHERE hold_id = $1`, [hold.holdId]);
  assert.equal((await free())[0].result, ADMISSION_RESULTS.GAVE_UP);
  assert.deepEqual(admission.calls, []);
  assert.equal((await state(pool, hold.holdId)).admission_released, true);
});

test('admission answers 400: stops (retrying cannot help) and logs an error', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await confirmedBooking('qt-bad');
  await pool.query(`UPDATE saga_state SET queue_token = $2 WHERE hold_id = $1`, [hold.holdId, 'x'.repeat(300)]);
  const logs = [];
  const [d] = await releaseSlots({ pool, admission: admission.client, config: CONFIG, log: (level, msg) => logs.push([level, msg]) });
  assert.equal(d.result, ADMISSION_RESULTS.REJECTED);
  assert.deepEqual(logs, [['error', 'admission refused to release the slot']]);
  assert.deepEqual(await free(), []);
});

test('two saga copies at once release each slot exactly once', async (t) => {
  if (skipIfNoPg(t)) return;
  for (let i = 0; i < 6; i++) await confirmedBooking(`qt-${i}`);
  const [a, b] = await Promise.all([free(), free()]);
  assert.equal(a.length + b.length, 6);
  assert.equal(admission.calls.length, 6, 'no slot released twice');
  assert.equal(admission.leases.size, 0);
});

test('crash during the call: the lease ends and the next pass frees the slot', async (t) => {
  if (skipIfNoPg(t)) return;
  const hold = await confirmedBooking('qt-crash');
  // A copy claimed the row (lease pushed admission_next_at out) and died before writing the result.
  await pool.query(`UPDATE saga_state SET admission_next_at = now() + interval '30 seconds' WHERE hold_id = $1`, [hold.holdId]);
  assert.deepEqual(await free(), [], 'leased by the dead copy');
  await pool.query(`UPDATE saga_state SET admission_next_at = now() WHERE hold_id = $1`, [hold.holdId]); // lease ends
  assert.equal((await free())[0].result, ADMISSION_RESULTS.RELEASED);
  await makeDue(pool, hold.holdId);
  assert.deepEqual(await pass(), [], 'the payment worker is not woken by this');
});

test('upgrade: a database from before #117 gets the columns at startup, keeps its rows, and new rows work', async (t) => {
  if (skipIfNoPg(t)) return;
  assert.equal(await ensureAdmissionColumns(pool), false, 'schema.sql already has every column: nothing to do');

  const old = await tryIsolatedPool();
  try {
    await old.query(`ALTER TABLE saga_state ${ADMISSION_COLUMNS.map((c) => `DROP COLUMN ${c}`).join(', ')}`);
    const idx = () => old.query(`SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'saga_state_admission_due_idx'`);
    assert.equal((await idx()).rowCount, 0, 'the old table has no admission index');
    await old.query(`INSERT INTO saga_state (hold_id, event_id, user_id, ticket_ids, amount_cents, status)
                     VALUES ('0ddba11a-0000-4000-8000-000000000003', 'evt-demo-1', 'maya', '{1}', 5000, 'CONFIRMED')`);

    const [x, y] = await Promise.all([ensureAdmissionColumns(old), ensureAdmissionColumns(old)]);
    assert.deepEqual([x, y].sort(), [false, true], 'two saga copies starting together: one adds the columns');
    assert.equal((await idx()).rowCount, 1);
    const { rows: [row] } = await old.query('SELECT * FROM saga_state');
    assert.equal(row.status, 'CONFIRMED', 'existing row kept');
    assert.equal(row.queue_token, null);
    assert.equal(row.admission_released, false);
    assert.equal(row.admission_attempts, 0);
    assert.deepEqual(await releaseSlots({ pool: old, admission: admission.client, config: CONFIG }), [],
      'old rows have no token, so nothing is released');

    slot('qt-new');
    const hold = await startBooking(old, { queueToken: 'qt-new' });
    await runDue({ pool: old, payment: payment.client, inventory: inventory.client, config: CONFIG });
    await deliver(old, 'payment-succeeded', { holdId: hold.holdId, paymentId: 'pay_9', amountCents: 10000, userId: 'maya' });
    await runDue({ pool: old, payment: payment.client, inventory: inventory.client, config: CONFIG });
    const [d] = await releaseSlots({ pool: old, admission: admission.client, config: CONFIG });
    assert.equal(d.result, ADMISSION_RESULTS.RELEASED);
    assert.equal(await ensureAdmissionColumns(old), false, 'a restart changes nothing');
  } finally { await old?.dispose(); }
});
