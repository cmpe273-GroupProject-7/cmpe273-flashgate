import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createProducer, createConsumer } from '@flashgate/common';
import { toEnvelope, publishBatch, rowProblem, TOPICS } from '../src/publisher.js';
import {
  tryIsolatedPool, tryKafka, insertRow, unpublishedIds, failedRows, killOpenTransaction, fakeProducer, DATABASE_URL, KAFKA_BROKERS,
} from './helpers.js';

test('toEnvelope wraps an inner payload using the row columns', () => {
  const row = {
    event_id: 'e-1', topic: 'booking-created', key: 'hold-1',
    payload: { holdId: 'hold-1' }, created_at: new Date('2026-11-10T18:00:00Z'),
  };
  assert.deepEqual(toEnvelope(row), {
    eventId: 'e-1', type: 'booking-created', version: 1,
    occurredAt: '2026-11-10T18:00:00.000Z', aggregateId: 'hold-1', payload: { holdId: 'hold-1' },
  });
});

test('toEnvelope always builds the envelope from the row (the outbox stores only the inner payload)', () => {
  const row = { event_id: 'e-2', topic: 'payment-failed', key: 'hold-2', payload: { holdId: 'hold-2' }, created_at: new Date() };
  const env = toEnvelope(row);
  assert.equal(env.eventId, 'e-2');
  assert.equal(env.aggregateId, 'hold-2');
  assert.equal(env.payload, row.payload);
});

test('rowProblem accepts contract rows and names unknown topics and bad payloads', () => {
  const ok = { event_id: 'e', topic: 'booking-created', key: 'h', payload: { holdId: 'h' }, created_at: new Date() };
  assert.equal(rowProblem(ok), null);
  assert.equal(TOPICS.size, 6);
  assert.match(rowProblem({ ...ok, topic: 'booking_created' }), /unknown topic "booking_created"/);
  assert.match(rowProblem({ ...ok, payload: 'oops' }), /invalid envelope/);
  assert.match(rowProblem({ ...ok, payload: null }), /invalid envelope/);
});

let pool;
before(async () => { pool = await tryIsolatedPool(); });
after(async () => { await pool?.dispose(); });
// Each test starts with an empty private outbox, so rows left by one test never leak into the next.
beforeEach(async () => { await pool?.query('TRUNCATE outbox'); });

const skipNoDb = (t) => t.skip(`Postgres not reachable at ${DATABASE_URL}`);

test('publishes rows in id order, keyed by aggregateId, then marks them', async (t) => {
  if (!pool) return skipNoDb(t);
  const a = await insertRow(pool, { key: 'hold-a' });
  const b = await insertRow(pool, { topic: 'payment-requested', key: 'hold-a' });
  const c = await insertRow(pool, { key: 'hold-b' });
  const producer = fakeProducer();

  const { published, failed } = await publishBatch(pool, producer);

  assert.deepEqual(published.map((r) => r.id), [a.id, b.id, c.id]);
  assert.deepEqual(failed, []);
  assert.deepEqual(producer.sent.map((m) => [m.topic, m.event.eventId, m.event.aggregateId]), [
    ['booking-created', a.event_id, 'hold-a'],
    ['payment-requested', b.event_id, 'hold-a'],
    ['booking-created', c.event_id, 'hold-b'],
  ]);
  assert.deepEqual(await unpublishedIds(pool), []);
});

test('respects batchSize and leaves the rest for the next batch', async (t) => {
  if (!pool) return skipNoDb(t);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await insertRow(pool, { key: `hold-${i}` })).id);

  assert.equal((await publishBatch(pool, fakeProducer(), { batchSize: 2 })).published.length, 2);
  assert.deepEqual(await unpublishedIds(pool), [ids[2]]);
  assert.equal((await publishBatch(pool, fakeProducer(), { batchSize: 2 })).published.length, 1);
  assert.deepEqual(await unpublishedIds(pool), []);
});

test('if Kafka fails, nothing is marked and the rows are retried later', async (t) => {
  if (!pool) return skipNoDb(t);
  const row = await insertRow(pool, { key: 'hold-down' });

  await assert.rejects(publishBatch(pool, fakeProducer({ fail: true })), /broker unavailable/);
  assert.deepEqual(await unpublishedIds(pool), [row.id]);

  const retry = fakeProducer();
  await publishBatch(pool, retry);
  assert.equal(retry.sent.length, 1);
  assert.deepEqual(await unpublishedIds(pool), []);
});

test('a row that can never be sent is set aside and does not block the rows behind it', async (t) => {
  if (!pool) return skipNoDb(t);
  const good1 = await insertRow(pool, { key: 'hold-g1' });
  const typo = await insertRow(pool, { topic: 'booking_created', key: 'hold-typo' });
  const junk = await insertRow(pool, { key: 'hold-junk', payload: 'oops' });
  const good2 = await insertRow(pool, { key: 'hold-g2' });
  const producer = fakeProducer();

  const { published, failed } = await publishBatch(pool, producer);

  assert.deepEqual(published.map((r) => r.id), [good1.id, good2.id]);
  assert.deepEqual(failed.map((r) => r.id), [typo.id, junk.id]);
  assert.deepEqual(producer.sent.map((m) => m.event.eventId), [good1.event_id, good2.event_id]);
  const aside = await failedRows(pool);
  assert.deepEqual(aside.map((r) => r.id), [typo.id, junk.id]);
  assert.match(aside[0].last_error, /unknown topic/);
  assert.match(aside[1].last_error, /invalid envelope/);
  assert.deepEqual(await unpublishedIds(pool), []);

  // Set-aside rows are never picked up again.
  const again = fakeProducer();
  assert.deepEqual(await publishBatch(pool, again), { published: [], failed: [] });
  assert.equal(again.sent.length, 0);
});

test('if Kafka fails, rows set aside in that batch are rolled back too and set aside again next time', async (t) => {
  if (!pool) return skipNoDb(t);
  const typo = await insertRow(pool, { topic: 'nope', key: 'hold-x' });
  const good = await insertRow(pool, { key: 'hold-y' });

  await assert.rejects(publishBatch(pool, fakeProducer({ fail: true })), /broker unavailable/);
  assert.deepEqual(await failedRows(pool), []);
  assert.deepEqual(await unpublishedIds(pool), [typo.id, good.id]);

  const { published, failed } = await publishBatch(pool, fakeProducer());
  assert.deepEqual(published.map((r) => r.id), [good.id]);
  assert.deepEqual(failed.map((r) => r.id), [typo.id]);
});

test('crash while sending (before Kafka accepts): nothing is marked and the next run sends everything', async (t) => {
  if (!pool) return skipNoDb(t);
  const rows = [await insertRow(pool, { key: 'hold-c1' }), await insertRow(pool, { key: 'hold-c2' })];
  const crashing = { async publish() { await killOpenTransaction(pool); throw new Error('process died'); } };

  await assert.rejects(publishBatch(pool, crashing));
  assert.deepEqual(await unpublishedIds(pool), rows.map((r) => r.id));

  const after = fakeProducer();
  await publishBatch(pool, after);
  assert.deepEqual(after.sent.map((m) => m.event.eventId), rows.map((r) => r.event_id));
  assert.deepEqual(await unpublishedIds(pool), []);
});

test('crash after Kafka accepted but before marking: rows are resent with the same eventId (consumers dedupe)', async (t) => {
  if (!pool) return skipNoDb(t);
  const rows = [await insertRow(pool, { key: 'hold-d1' }), await insertRow(pool, { key: 'hold-d1', topic: 'payment-requested' })];
  const kafka = fakeProducer();
  const sendThenDie = { async publish(items) { await kafka.publish(items); await killOpenTransaction(pool); } };

  await assert.rejects(publishBatch(pool, sendThenDie));
  assert.deepEqual(await unpublishedIds(pool), rows.map((r) => r.id), 'not marked, so they will be sent again');

  await publishBatch(pool, kafka);
  const ids = kafka.sent.map((m) => m.event.eventId);
  assert.equal(ids.length, 4, 'each row reached Kafka twice (at-least-once)');
  assert.deepEqual(ids.slice(2), ids.slice(0, 2), 'the resend carries the same eventIds, in the same order');
  assert.deepEqual(await unpublishedIds(pool), []);
});

test('a set-aside row stays set aside across a crash and restart', async (t) => {
  if (!pool) return skipNoDb(t);
  const bad = await insertRow(pool, { topic: 'nope', key: 'hold-b' });
  await publishBatch(pool, fakeProducer());
  // A new publisher (as after a restart) must not pick it up again.
  const restarted = fakeProducer();
  assert.deepEqual(await publishBatch(pool, restarted), { published: [], failed: [] });
  assert.deepEqual((await failedRows(pool)).map((r) => r.id), [bad.id]);
});

test('two publishers running at once never send the same row twice', async (t) => {
  if (!pool) return skipNoDb(t);
  const ids = [];
  for (let i = 0; i < 20; i++) ids.push((await insertRow(pool, { key: `hold-${i % 4}` })).event_id);
  const p1 = fakeProducer();
  const p2 = fakeProducer();

  while ((await unpublishedIds(pool)).length > 0) {
    await Promise.all([publishBatch(pool, p1, { batchSize: 3 }), publishBatch(pool, p2, { batchSize: 3 })]);
  }

  const sent = [...p1.sent, ...p2.sent].map((m) => m.event.eventId);
  assert.equal(sent.length, ids.length);
  assert.deepEqual(new Set(sent), new Set(ids));
});

test('end to end: rows reach real Kafka in order and get marked', async (t) => {
  if (!pool) return skipNoDb(t);
  const kafka = await tryKafka();
  if (!kafka) return t.skip(`Kafka not reachable at ${KAFKA_BROKERS}`);

  const topic = `test-outbox-${randomUUID()}`;
  const rows = [];
  for (let i = 0; i < 3; i++) rows.push(await insertRow(pool, { topic, key: 'hold-e2e', payload: { holdId: 'hold-e2e', n: i } }));

  const producer = await createProducer('outbox-test-producer', { kafka });
  const consumer = await createConsumer(`outbox-test-${randomUUID()}`, { kafka });
  try {
    // A throwaway test topic, so real topics stay clean; it is added to the allowlist for this test only.
    await publishBatch(pool, producer, { topics: new Set([...TOPICS, topic]) });
    assert.deepEqual(await unpublishedIds(pool), []);

    const received = [];
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for messages')), 20000);
      consumer.run([topic], async ({ event }) => {
        received.push(event);
        if (received.length === rows.length) { clearTimeout(timer); resolve(); }
      }).catch(reject);
    });
    assert.deepEqual(received.map((e) => e.eventId), rows.map((r) => r.event_id));
    assert.deepEqual(received.map((e) => e.payload.n), [0, 1, 2]);
    assert.ok(received.every((e) => e.aggregateId === 'hold-e2e' && e.version === 1));
  } finally {
    await consumer.disconnect();
    await producer.disconnect();
  }
});
