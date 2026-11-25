import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import client from 'prom-client';
import { createKafka, createPool, withTransaction, startIdempotentConsumer } from '@flashgate/common';
import { createMetrics, handleEvent, kindFor, render } from '../src/notify.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flashgate:flashgate@localhost:5432/flashgate';
const BROKERS = process.env.TEST_KAFKA_BROKERS ?? process.env.KAFKA_BROKERS ?? 'localhost:29092';
const SCHEMA_SQL = readFileSync(new URL('../../../contracts/db/schema.sql', import.meta.url), 'utf8');
const SCHEMA_LOCK = 273001; // same lock as the other services' tests

const event = (type, payload) => ({
  eventId: randomUUID(), type, version: 1, occurredAt: new Date().toISOString(), aggregateId: payload.holdId, payload,
});
const confirmed = (holdId, extra = {}) => event('booking-confirmed', { holdId, eventId: 'evt-demo-1', userId: 'maya', ticketIds: ['101', '102'], paymentId: 'pay_1', ...extra });
const failed = (holdId, reason = 'card_declined', extra = {}) => event('payment-failed', { holdId, reason, userId: 'maya', ...extra });
const released = (holdId, reason, extra = {}) => event('inventory-released', { holdId, eventId: 'evt-demo-1', ticketIds: ['101', '102'], reason, userId: 'maya', ...extra });

// --- Pure rules (no database) -----------------------------------------------------------------------------

test('kindFor: which event means which message', () => {
  const h = randomUUID();
  assert.equal(kindFor(confirmed(h)), 'CONFIRMED');
  assert.equal(kindFor(failed(h, 'card_declined')), 'PAYMENT_FAILED');
  assert.equal(kindFor(failed(h, 'processor_error')), 'PAYMENT_FAILED');
  assert.equal(kindFor(failed(h, 'deadline_exceeded')), 'PAYMENT_TIMEOUT', 'same rule as the saga');
  assert.equal(kindFor(failed(h, 'cancelled')), 'PAYMENT_TIMEOUT', 'same rule as the saga');
  for (const reason of ['PAYMENT_FAILED', 'PAYMENT_TIMEOUT', 'EXPIRED', 'CANCELLED']) assert.equal(kindFor(released(h, reason)), reason);
  assert.equal(kindFor(released(h, 'SOMETHING_NEW')), null, 'unknown reason: no message rather than a wrong one');
  assert.equal(kindFor(event('payment-succeeded', { holdId: h, paymentId: 'p', amountCents: 1, userId: 'maya' })), null);
  assert.equal(kindFor(event('booking-created', { holdId: h })), null);
});

test('render: subject per kind, tickets and the card reason in the body', () => {
  const m = render('CONFIRMED', { holdId: 'h1', ticketIds: ['101', '102'] });
  assert.equal(m.subject, 'Your tickets are booked');
  assert.match(m.body, /Tickets: 101, 102/);
  assert.match(render('PAYMENT_FAILED', { holdId: 'h1', reason: 'card_declined' }).body, /Reason: card_declined/);
  assert.doesNotMatch(render('PAYMENT_FAILED', { holdId: 'h1', reason: 'PAYMENT_FAILED' }).body, /Reason/);
});

// --- With Postgres ----------------------------------------------------------------------------------------

let pool;
let admin;
let schema;

before(async () => {
  admin = createPool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 1000, max: 1 });
  try {
    const c = await admin.connect();
    try {
      await c.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK]);
      await c.query(SCHEMA_SQL);
      schema = `test_notification_${randomBytes(4).toString('hex')}`;
      await c.query(`CREATE SCHEMA ${schema}`);
      for (const table of ['notifications_sent', 'processed_events', 'consumer_attempts']) {
        await c.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);
      }
    } finally {
      await c.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK]).catch(() => {});
      c.release();
    }
    pool = createPool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  } catch {
    pool = null;
  }
});

after(async () => {
  await pool?.end();
  if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
  await admin?.end();
});

const skipUnlessDb = (t) => {
  if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; }
  return false;
};

/** Deliver an event as the consumer would: inside a transaction. Collects the "emails" in `sent`. */
function mailbox() {
  const registry = new client.Registry();
  const metrics = createMetrics(registry, client);
  const sent = [];
  const log = (level, msg, extra) => { if (msg === 'email sent (mock)') sent.push(extra); };
  const deliver = (e, opts = {}) => withTransaction(pool, (tx) => handleEvent(tx, e, { metrics, log, ...opts }));
  return { sent, deliver, registry };
}

const rows = async (holdId) =>
  (await pool.query('SELECT kind FROM notifications_sent WHERE hold_id = $1 ORDER BY kind', [holdId])).rows.map((r) => r.kind);

test('booking-confirmed -> one "tickets booked" email to the user, recorded', async (t) => {
  if (skipUnlessDb(t)) return;
  const { sent, deliver, registry } = mailbox();
  const h = randomUUID();
  assert.deepEqual(await deliver(confirmed(h)), { result: 'sent', kind: 'CONFIRMED' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'maya');
  assert.equal(sent[0].subject, 'Your tickets are booked');
  assert.deepEqual(await rows(h), ['CONFIRMED']);
  assert.match(await registry.metrics(), /notifications_sent_total\{kind="CONFIRMED"\} 1/);
});

test('the same event delivered twice -> one email', async (t) => {
  if (skipUnlessDb(t)) return;
  const { sent, deliver } = mailbox();
  const h = randomUUID();
  const e = confirmed(h);
  await deliver(e);
  assert.deepEqual(await deliver(e), { result: 'already_sent', kind: 'CONFIRMED' });
  assert.equal(sent.length, 1);
  assert.deepEqual(await rows(h), ['CONFIRMED']);
});

test('payment-failed then inventory-released (PAYMENT_FAILED) for one hold -> one email', async (t) => {
  if (skipUnlessDb(t)) return;
  const { sent, deliver, registry } = mailbox();
  const h = randomUUID();
  assert.equal((await deliver(failed(h, 'card_declined'))).result, 'sent');
  assert.equal((await deliver(released(h, 'PAYMENT_FAILED'))).result, 'already_sent');
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /Reason: card_declined/, 'the first event (with the card reason) wins');
  assert.match(await registry.metrics(), /notifications_skipped_total\{reason="already_sent"\} 1/);
});

test('timeout: payment-failed (deadline_exceeded) and inventory-released (PAYMENT_TIMEOUT) -> one timeout email', async (t) => {
  if (skipUnlessDb(t)) return;
  const { sent, deliver } = mailbox();
  const h = randomUUID();
  await deliver(failed(h, 'deadline_exceeded'));
  await deliver(released(h, 'PAYMENT_TIMEOUT'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'PAYMENT_TIMEOUT');
  assert.deepEqual(await rows(h), ['PAYMENT_TIMEOUT']);
});

test('in either order: inventory-released first, then a late payment-failed -> still one email', async (t) => {
  if (skipUnlessDb(t)) return;
  const { sent, deliver } = mailbox();
  const h = randomUUID();
  await deliver(released(h, 'PAYMENT_FAILED'));
  await deliver(failed(h, 'card_declined'));
  assert.equal(sent.length, 1);
});

test('crash after the email but before commit -> nothing kept; the retry sends exactly once', async (t) => {
  if (skipUnlessDb(t)) return;
  const { sent, deliver } = mailbox();
  const h = randomUUID();
  const e = confirmed(h);
  const crashingLog = (level, msg) => { if (msg === 'email sent (mock)') throw new Error('process died here'); };
  await assert.rejects(deliver(e, { log: crashingLog }), /process died here/);
  assert.deepEqual(await rows(h), [], 'the transaction rolled back: no row, so the retry is not mistaken for a duplicate');
  assert.equal((await deliver(e)).result, 'sent');
  assert.equal(sent.length, 1);
  assert.deepEqual(await rows(h), ['CONFIRMED']);
});

test('no userId -> skipped and counted, no error (retrying cannot add the field)', async (t) => {
  if (skipUnlessDb(t)) return;
  const { sent, deliver, registry } = mailbox();
  const h = randomUUID();
  const e = failed(h);
  delete e.payload.userId;
  assert.deepEqual(await deliver(e), { result: 'no_user', kind: 'PAYMENT_FAILED' });
  assert.equal(sent.length, 0);
  assert.deepEqual(await rows(h), []);
  assert.match(await registry.metrics(), /notifications_skipped_total\{reason="no_user"\} 1/);
});

test('payment-succeeded -> no email (booking-confirmed is the one that matters)', async (t) => {
  if (skipUnlessDb(t)) return;
  const { sent, deliver } = mailbox();
  const h = randomUUID();
  assert.deepEqual(await deliver(event('payment-succeeded', { holdId: h, paymentId: 'p', amountCents: 1, userId: 'maya' })), { result: 'no_message' });
  assert.equal(sent.length, 0);
  assert.deepEqual(await rows(h), []);
});

test('two copies of notification racing on the same outcome -> one email', async (t) => {
  if (skipUnlessDb(t)) return;
  const { sent, deliver } = mailbox();
  const h = randomUUID();
  const results = await Promise.all([deliver(confirmed(h)), deliver(confirmed(h)), deliver(confirmed(h))]);
  assert.equal(results.filter((r) => r.result === 'sent').length, 1);
  assert.equal(sent.length, 1);
});

// --- With Postgres + Kafka: the real consumer path ---------------------------------------------------------

test('through Kafka and the S2 consumer: redelivery and twin events -> one email per outcome', async (t) => {
  if (skipUnlessDb(t)) return;
  const probe = createKafka('s4-probe', { brokers: BROKERS, retry: { retries: 0 }, connectionTimeout: 1000, logLevel: 0 }).admin();
  try {
    await probe.connect();
    await probe.listTopics();
  } catch {
    t.skip(`Kafka not reachable at ${BROKERS}`);
    return;
  } finally {
    await probe.disconnect().catch(() => {});
  }

  const kafka = createKafka('s4-test', { brokers: BROKERS, logLevel: 0 });
  const id = randomBytes(4).toString('hex');
  const topicOf = { 'booking-confirmed': `s4-test-confirmed-${id}`, 'payment-failed': `s4-test-failed-${id}`, 'inventory-released': `s4-test-released-${id}` };
  const { sent, registry } = mailbox();
  const metrics = createMetrics(new client.Registry(), client);
  const log = (level, msg, extra) => { if (msg === 'email sent (mock)') sent.push(extra); };
  const consumer = await startIdempotentConsumer({
    kafka, pool, groupId: `s4-test-${id}`, topics: Object.values(topicOf), registry, log: () => {},
    handler: ({ event: e, tx }) => handleEvent(tx, e, { metrics, log }),
  });
  t.after(() => consumer.stop());

  const producer = kafka.producer();
  await producer.connect();
  t.after(() => producer.disconnect());
  const publish = (e) => producer.send({ topic: topicOf[e.type], acks: -1, messages: [{ key: e.payload.holdId, value: JSON.stringify(e) }] });

  const ok = randomUUID();
  const bad = randomUUID();
  const c = confirmed(ok);
  await publish(c);
  await publish(c); // redelivery / outbox resend: same eventId
  await publish(failed(bad));
  await publish(released(bad, 'PAYMENT_FAILED')); // twin event, different eventId, same outcome

  const deadline = Date.now() + 20000;
  while ((await pool.query('SELECT count(*)::int AS n FROM processed_events WHERE consumer = $1', [`s4-test-${id}`])).rows[0].n < 3) {
    if (Date.now() > deadline) throw new Error('consumer did not process the events in time');
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 300)); // give a wrong extra delivery the chance to show up
  assert.deepEqual(sent.map((s) => `${s.holdId}:${s.kind}`).sort(), [`${bad}:PAYMENT_FAILED`, `${ok}:CONFIRMED`].sort());
  assert.deepEqual(await rows(ok), ['CONFIRMED']);
  assert.deepEqual(await rows(bad), ['PAYMENT_FAILED']);
});
