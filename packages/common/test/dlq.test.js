import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import kafkajs from 'kafkajs';
import { createKafka, createPool, startIdempotentConsumer, listDlq, replayDlq } from '../src/index.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flashgate:flashgate@localhost:5432/flashgate';
const BROKERS = process.env.TEST_KAFKA_BROKERS ?? process.env.KAFKA_BROKERS ?? 'localhost:29092';
const SCHEMA_SQL = readFileSync(new URL('../../../contracts/db/schema.sql', import.meta.url), 'utf8');
const SCHEMA_LOCK = 273001;

let pool, admin, schema, kafka, raw;

before(async () => {
  admin = createPool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 1000, max: 1 });
  try {
    const c = await admin.connect();
    try {
      await c.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK]);
      await c.query(SCHEMA_SQL);
      schema = `test_dlq_${randomBytes(4).toString('hex')}`;
      await c.query(`CREATE SCHEMA ${schema}`);
      for (const t of ['processed_events', 'consumer_attempts', 'outbox']) await c.query(`CREATE TABLE ${schema}.${t} (LIKE public.${t} INCLUDING ALL)`);
      await c.query(`CREATE TABLE ${schema}.effects (event_id UUID NOT NULL, note TEXT)`);
    } finally {
      await c.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK]).catch(() => {});
      c.release();
    }
    pool = createPool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  } catch {
    pool = null;
  }
  const probe = createKafka('dlq-probe', { brokers: BROKERS, retry: { retries: 0 }, connectionTimeout: 1000, logLevel: 0 }).admin();
  try {
    await probe.connect();
    await probe.listTopics();
    kafka = createKafka('dlq-test', { brokers: BROKERS, logLevel: 0 });
    raw = kafka.producer();
    await raw.connect();
  } catch {
    kafka = null;
  } finally {
    await probe.disconnect().catch(() => {});
  }
});

after(async () => {
  await raw?.disconnect().catch(() => {});
  await pool?.end();
  if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
  await admin?.end();
});

const skip = (t) => {
  if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; }
  if (!kafka) { t.skip(`Kafka not reachable at ${BROKERS}`); return true; }
  return false;
};
const envelope = (holdId) => ({ eventId: randomUUID(), type: 'booking-created', version: 1, occurredAt: new Date().toISOString(), aggregateId: holdId, payload: { holdId } });
const send = (topic, e) => raw.send({ topic, messages: [{ key: e.aggregateId, value: JSON.stringify(e) }] });
async function waitFor(fn, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('timed out');
}
const effects = async (id) => (await pool.query('SELECT count(*)::int n FROM effects WHERE event_id = $1', [id])).rows[0].n;

test('parked message: listed, dry run changes nothing, replay after the fix handles it exactly once', async (t) => {
  if (skip(t)) return;
  const topic = `dlq-${randomUUID()}`;
  const groupId = `dlq-${randomUUID()}`;
  let broken = true; // the "bug" that parks the message
  const consumer = await startIdempotentConsumer({
    kafka, pool, groupId, topics: [topic], maxRetries: 1, retryBaseMs: 10, retryCapMs: 20, log: () => {},
    handler: async ({ event, tx }) => {
      if (broken) throw new Error('payment service bug');
      await tx.query('INSERT INTO effects (event_id, note) VALUES ($1, $2)', [event.eventId, event.payload.holdId]);
    },
  });
  t.after(() => consumer.stop());

  const e = envelope('hold-dlq');
  await send(topic, e);
  await waitFor(async () => (await listDlq(pool, { consumer: groupId })).length === 1);
  const [row] = await listDlq(pool, { consumer: groupId });
  assert.equal(row.event_id, e.eventId);
  assert.match(row.last_error, /payment service bug/);

  const dry = await replayDlq({ kafka, pool, consumer: groupId, eventIds: [e.eventId], topics: [topic], dryRun: true });
  assert.deepEqual(dry.wouldReplay.map((r) => [r.eventId, r.topic]), [[e.eventId, topic]]);
  assert.equal((await listDlq(pool, { consumer: groupId })).length, 1, 'dry run leaves the DLQ mark in place');

  broken = false; // the fix is deployed
  const res = await replayDlq({ kafka, pool, consumer: groupId, eventIds: [e.eventId], topics: [topic] });
  assert.equal(res.replayed.length, 1);
  await waitFor(async () => (await effects(e.eventId)) === 1);
  assert.equal((await listDlq(pool, { consumer: groupId })).length, 0, 'no longer parked');

  // Replaying again is safe: it is no longer parked, so nothing is sent, and the effect stays at one.
  const again = await replayDlq({ kafka, pool, consumer: groupId, eventIds: [e.eventId], topics: [topic] });
  assert.deepEqual([again.replayed.length, again.notFound], [0, [e.eventId]]);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await effects(e.eventId), 1, 'handled exactly once');
});

test('replay --all sends back only what this consumer parked; other consumers of the topic do nothing twice', async (t) => {
  if (skip(t)) return;
  const topic = `dlq-${randomUUID()}`;
  const failing = `dlq-a-${randomUUID()}`, healthy = `dlq-b-${randomUUID()}`;
  let broken = true;
  const seen = { [healthy]: 0 };
  const a = await startIdempotentConsumer({ kafka, pool, groupId: failing, topics: [topic], maxRetries: 0, log: () => {},
    handler: async ({ event, tx }) => { if (broken) throw new Error('bug'); await tx.query('INSERT INTO effects VALUES ($1, $2)', [event.eventId, 'a']); } });
  const b = await startIdempotentConsumer({ kafka, pool, groupId: healthy, topics: [topic], log: () => {},
    handler: async () => { seen[healthy] += 1; } });
  t.after(() => Promise.all([a.stop(), b.stop()]));

  const es = [envelope('h1'), envelope('h2')];
  for (const e of es) await send(topic, e);
  await waitFor(async () => (await listDlq(pool, { consumer: failing })).length === 2 && seen[healthy] === 2);
  broken = false;
  const res = await replayDlq({ kafka, pool, consumer: failing, all: true, topics: [topic] });
  assert.equal(res.replayed.length, 2);
  await waitFor(async () => (await effects(es[0].eventId)) === 1 && (await effects(es[1].eventId)) === 1);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(seen[healthy], 2, 'the healthy consumer skipped the replayed copies (processed_events)');
});

test('DLQ topics are kept 30 days by default, so parked messages are still there to replay', async (t) => {
  if (skip(t)) return;
  const topic = `dlq-ret-${randomUUID()}`;
  const c = await startIdempotentConsumer({ kafka, pool, groupId: `dlq-${randomUUID()}`, topics: [topic], handler: async () => {}, log: () => {} });
  t.after(() => c.stop());
  const ad = kafka.admin();
  await ad.connect();
  try {
    const { resources } = await ad.describeConfigs({ includeSynonyms: false, resources: [{ type: kafkajs.ConfigResourceTypes.TOPIC, name: `${topic}.dlq`, configNames: ['retention.ms'] }] });
    assert.equal(resources[0].configEntries[0].configValue, String(30 * 24 * 3600 * 1000));
  } finally {
    await ad.disconnect();
  }
});

test('replay needs a consumer and either eventIds or all', async () => {
  await assert.rejects(replayDlq({ kafka: {}, pool: {}, eventIds: ['x'] }), /consumer is required/);
  await assert.rejects(replayDlq({ kafka: {}, pool: {}, consumer: 'saga' }), /eventIds, or all/);
});
