import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import client from 'prom-client';
import { createKafka, createPool, startIdempotentConsumer, backoffMs } from '../src/index.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flashgate:flashgate@localhost:5432/flashgate';
const BROKERS = process.env.TEST_KAFKA_BROKERS ?? process.env.KAFKA_BROKERS ?? 'localhost:29092';
const SCHEMA_SQL = readFileSync(new URL('../../../contracts/db/schema.sql', import.meta.url), 'utf8');
const SCHEMA_LOCK = 273001; // same lock as the other DB tests, so the schema is never applied twice at once

test('backoffMs: equal jitter, doubling, capped', () => {
  const at = (retry, r) => backoffMs(retry, { baseMs: 1000, capMs: 16000, random: () => r });
  assert.deepEqual([at(1, 0), at(1, 1)], [500, 1000]);
  assert.deepEqual([at(2, 0), at(2, 1)], [1000, 2000]);
  assert.deepEqual([at(5, 0), at(5, 1)], [8000, 16000]);
  assert.deepEqual([at(9, 0), at(9, 1)], [8000, 16000]);
});

// --- Postgres + Kafka -------------------------------------------------------------------------------------

let pool;
let admin;
let schema;
let kafka;
let raw;

before(async () => {
  admin = createPool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 1000, max: 1 });
  try {
    const c = await admin.connect();
    try {
      await c.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK]);
      await c.query(SCHEMA_SQL);
      schema = `test_consumer_${randomBytes(4).toString('hex')}`;
      await c.query(`CREATE SCHEMA ${schema}`);
      await c.query(`CREATE TABLE ${schema}.processed_events (LIKE public.processed_events INCLUDING ALL)`);
      await c.query(`CREATE TABLE ${schema}.consumer_attempts (LIKE public.consumer_attempts INCLUDING ALL)`);
      await c.query(`CREATE TABLE ${schema}.effects (event_id UUID NOT NULL, note TEXT)`);
    } finally {
      await c.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK]).catch(() => {});
      c.release();
    }
    pool = createPool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  } catch {
    pool = null;
  }
  const probe = createKafka('s2-probe', { brokers: BROKERS, retry: { retries: 0 }, connectionTimeout: 1000, logLevel: 0 }).admin();
  try {
    await probe.connect();
    await probe.listTopics();
    kafka = createKafka('s2-test', { brokers: BROKERS, logLevel: 0 });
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

// Each test starts with no side effects recorded (every test also uses its own topic and consumer group).
beforeEach(async () => { await pool?.query('TRUNCATE effects'); });

function skipUnlessInfra(t) {
  if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; }
  if (!kafka) { t.skip(`Kafka not reachable at ${BROKERS}`); return true; }
  return false;
}

const envelope = (holdId = 'hold-1', payload = { holdId }) => ({
  eventId: randomUUID(), type: 'booking-created', version: 1, occurredAt: new Date().toISOString(), aggregateId: holdId, payload,
});

async function send(topic, ...values) {
  await raw.send({ topic, acks: -1, messages: values.map((v) => ({ key: 'k', value: typeof v === 'string' ? v : JSON.stringify(v) })) });
}

async function waitFor(check, ms = 20000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const effects = async () => (await pool.query('SELECT event_id, note FROM effects ORDER BY note')).rows;
const attemptsRow = async (groupId, eventId) =>
  (await pool.query('SELECT attempts, last_error, dlq_at FROM consumer_attempts WHERE consumer = $1 AND event_id = $2', [groupId, eventId])).rows[0];

/** Reads everything that lands in `<topic>.dlq` (value + headers as strings). */
async function dlqReader(topic) {
  const got = [];
  const a = kafka.admin();
  await a.connect();
  await a.createTopics({ waitForLeaders: true, topics: [{ topic: `${topic}.dlq` }] });
  await a.disconnect();
  const c = kafka.consumer({ groupId: `dlq-reader-${randomUUID()}` });
  await c.connect();
  await c.subscribe({ topics: [`${topic}.dlq`], fromBeginning: true });
  await c.run({
    eachMessage: async ({ message }) => {
      const headers = Object.fromEntries(Object.entries(message.headers).map(([k, v]) => [k, v.toString()]));
      got.push({ value: message.value.toString(), headers });
    },
  });
  return { got, stop: () => c.disconnect() };
}

async function start(t, opts) {
  const consumer = await startIdempotentConsumer({ kafka, pool, retryBaseMs: 20, retryCapMs: 40, log: () => {}, ...opts });
  t.after(() => consumer.stop());
  return consumer;
}

const recordEffect = async ({ event, tx }) => {
  await tx.query('INSERT INTO effects (event_id, note) VALUES ($1, $2)', [event.eventId, event.payload.holdId]);
};

test('same event delivered twice -> handler side effect happens once (issue #16)', async (t) => {
  if (skipUnlessInfra(t)) return;
  const topic = `s2-dup-${randomUUID()}`;
  const groupId = `s2-${randomUUID()}`;
  const e = envelope('hold-dup');
  const after = envelope('hold-z');
  await send(topic, e, e, after); // e twice, as Kafka redelivery or an outbox resend would

  const registry = new client.Registry();
  await start(t, { groupId, topics: [topic], handler: recordEffect, registry });
  await waitFor(async () => (await effects()).some((r) => r.note === 'hold-z'));

  assert.deepEqual((await effects()).filter((r) => r.event_id === e.eventId).length, 1);
  assert.match(await registry.metrics(), new RegExp(`consumer_duplicates_skipped_total\\{consumer="${groupId}"\\} 1`));
});

test('a failing handler is retried, rolls back each failed try, and succeeds once', async (t) => {
  if (skipUnlessInfra(t)) return;
  const topic = `s2-retry-${randomUUID()}`;
  const groupId = `s2-${randomUUID()}`;
  const e = envelope('hold-retry');
  const next = envelope('hold-next');
  await send(topic, e, next);

  let calls = 0;
  await start(t, {
    groupId, topics: [topic], maxRetries: 5,
    handler: async (ctx) => {
      if (ctx.event.eventId === e.eventId && ++calls < 3) {
        await recordEffect(ctx); // written, then thrown away by the rollback
        throw new Error(`boom ${calls}`);
      }
      await recordEffect(ctx);
    },
  });
  await waitFor(async () => (await effects()).some((r) => r.note === 'hold-next'));

  assert.equal(calls, 3);
  assert.deepEqual((await effects()).map((r) => r.note), ['hold-next', 'hold-retry'], 'one effect each; failed tries rolled back');
  assert.equal(await attemptsRow(groupId, e.eventId), undefined, 'attempt row removed once handled');
});

test('a message that always fails goes to <topic>.dlq after maxRetries, and the next message still flows', async (t) => {
  if (skipUnlessInfra(t)) return;
  const topic = `s2-dlq-${randomUUID()}`;
  const groupId = `s2-${randomUUID()}`;
  const bad = envelope('hold-bad');
  const good = envelope('hold-good');
  await send(topic, bad, good);
  const dlq = await dlqReader(topic);
  t.after(() => dlq.stop());

  let calls = 0;
  const registry = new client.Registry();
  await start(t, {
    groupId, topics: [topic], maxRetries: 2, registry,
    handler: async (ctx) => {
      if (ctx.event.eventId === bad.eventId) { calls += 1; throw new Error('payment service down'); }
      await recordEffect(ctx);
    },
  });
  await waitFor(async () => dlq.got.length === 1 && (await effects()).length === 1);

  assert.equal(calls, 3, '1 try + 2 retries');
  assert.equal(JSON.parse(dlq.got[0].value).eventId, bad.eventId, 'original message, unchanged');
  assert.equal(dlq.got[0].headers['dlq-consumer'], groupId);
  assert.equal(dlq.got[0].headers['dlq-attempts'], '3');
  assert.match(dlq.got[0].headers['dlq-error'], /payment service down/);
  assert.match(dlq.got[0].headers['dlq-original'], new RegExp(`^${topic}/\\d+/0$`), 'topic/partition/offset');
  assert.ok((await attemptsRow(groupId, bad.eventId)).dlq_at, 'marked as sent to the DLQ');
  assert.deepEqual((await effects()).map((r) => r.note), ['hold-good']);
  const text = await registry.metrics();
  assert.match(text, new RegExp(`dlq_messages_total\\{topic="${topic}",consumer="${groupId}"\\} 1`));
  assert.match(text, new RegExp(`consumer_dlq_messages\\{consumer="${groupId}"\\} 1`), 'gauge read from the table');
});

test('a message that is not a valid envelope goes to the DLQ straight away', async (t) => {
  if (skipUnlessInfra(t)) return;
  const topic = `s2-junk-${randomUUID()}`;
  const groupId = `s2-${randomUUID()}`;
  const good = envelope('hold-after-junk');
  await send(topic, 'not json at all', good);
  const dlq = await dlqReader(topic);
  t.after(() => dlq.stop());

  let calls = 0;
  await start(t, { groupId, topics: [topic], handler: async (ctx) => { calls += 1; await recordEffect(ctx); } });
  await waitFor(async () => dlq.got.length === 1 && (await effects()).length === 1);

  assert.equal(calls, 1, 'handler never sees the junk');
  assert.equal(dlq.got[0].value, 'not json at all');
  assert.equal(dlq.got[0].headers['dlq-attempts'], '0');
  assert.match(dlq.got[0].headers['dlq-error'], /invalid envelope/);
});

test('crash loop: attempts survive restarts, so a message that keeps killing the process still reaches the DLQ', async (t) => {
  if (skipUnlessInfra(t)) return;
  const topic = `s2-crash-${randomUUID()}`;
  const groupId = `s2-${randomUUID()}`;
  const poison = envelope('hold-poison');
  const good = envelope('hold-ok');
  await send(topic, poison, good);
  // Earlier processes started 3 tries (the limit with maxRetries: 2) and each died mid-handler.
  await pool.query('INSERT INTO consumer_attempts (consumer, event_id, attempts, last_error) VALUES ($1, $2, 3, $3)',
    [groupId, poison.eventId, 'process crashed']);
  const dlq = await dlqReader(topic);
  t.after(() => dlq.stop());

  let calls = 0;
  await start(t, { groupId, topics: [topic], maxRetries: 2, handler: async (ctx) => { calls += 1; await recordEffect(ctx); } });
  await waitFor(async () => dlq.got.length === 1 && (await effects()).length === 1);

  assert.equal(calls, 1, 'the poison message is not run a 4th time; only the good one runs');
  assert.equal(dlq.got[0].headers['dlq-attempts'], '3');
  assert.equal(dlq.got[0].headers['dlq-error'], 'process crashed');
});

test('a restart in the middle of retries continues the count instead of starting over', async (t) => {
  if (skipUnlessInfra(t)) return;
  const topic = `s2-resume-${randomUUID()}`;
  const groupId = `s2-${randomUUID()}`;
  const e = envelope('hold-resume');
  await send(topic, e);
  await pool.query('INSERT INTO consumer_attempts (consumer, event_id, attempts, last_error) VALUES ($1, $2, 2, $3)',
    [groupId, e.eventId, 'failed before the restart']);
  const dlq = await dlqReader(topic);
  t.after(() => dlq.stop());

  let calls = 0;
  await start(t, { groupId, topics: [topic], maxRetries: 2, handler: async () => { calls += 1; throw new Error('still failing'); } });
  await waitFor(async () => dlq.got.length === 1);

  assert.equal(calls, 1, 'only the 3rd try was left');
  assert.equal(dlq.got[0].headers['dlq-attempts'], '3');
});

test('a message already sent to the DLQ before a crash is not sent again when redelivered', async (t) => {
  if (skipUnlessInfra(t)) return;
  const topic = `s2-dlqonce-${randomUUID()}`;
  const groupId = `s2-${randomUUID()}`;
  const e = envelope('hold-x');
  const next = envelope('hold-y');
  await send(topic, e, next);
  await pool.query('INSERT INTO consumer_attempts (consumer, event_id, attempts, last_error, dlq_at) VALUES ($1, $2, 6, $3, now())',
    [groupId, e.eventId, 'old failure']);
  const dlq = await dlqReader(topic);
  t.after(() => dlq.stop());

  let calls = 0;
  await start(t, { groupId, topics: [topic], handler: async (ctx) => { calls += 1; await recordEffect(ctx); } });
  await waitFor(async () => (await effects()).length === 1);
  await new Promise((r) => setTimeout(r, 1000)); // give a wrong second DLQ copy time to show up

  assert.equal(calls, 1, 'only the next message runs');
  assert.equal(dlq.got.length, 0);
});

test('dedupe: false (Redis consumers like the projector) runs every delivery and passes no transaction', async (t) => {
  if (skipUnlessInfra(t)) return;
  const topic = `s2-nodedupe-${randomUUID()}`;
  const groupId = `s2-${randomUUID()}`;
  const e = envelope('hold-redis');
  await send(topic, e, e);

  const seen = [];
  await start(t, { groupId, topics: [topic], dedupe: false, handler: async ({ event, tx }) => { seen.push([event.eventId, tx]); } });
  await waitFor(async () => seen.length === 2);

  assert.deepEqual(seen, [[e.eventId, null], [e.eventId, null]]);
  const { rows } = await pool.query('SELECT 1 FROM processed_events WHERE consumer = $1', [groupId]);
  assert.equal(rows.length, 0);
});

test('starting before the topic exists works (services usually start before the first message)', async (t) => {
  if (skipUnlessInfra(t)) return;
  const topic = `s2-fresh-${randomUUID()}`; // never written to yet
  const groupId = `s2-${randomUUID()}`;
  await start(t, { groupId, topics: [topic], handler: recordEffect });
  const e = envelope('hold-later');
  await send(topic, e);
  await waitFor(async () => (await effects()).length === 1);
  assert.equal((await effects())[0].note, 'hold-later');
});

test('counters start at 0, so dashboards and alerts show 0 instead of "No data" before the first duplicate/retry/DLQ', async (t) => {
  if (skipUnlessInfra(t)) return;
  const topic = `s2-zero-${randomUUID()}`;
  const groupId = `s2-${randomUUID()}`;
  const registry = new client.Registry();
  await start(t, { groupId, topics: [topic], handler: recordEffect, registry });
  const text = await registry.metrics();
  assert.match(text, new RegExp(`consumer_duplicates_skipped_total\\{consumer="${groupId}"\\} 0`));
  assert.match(text, new RegExp(`consumer_retries_total\\{consumer="${groupId}"\\} 0`));
  assert.match(text, new RegExp(`dlq_messages_total\\{topic="${topic}",consumer="${groupId}"\\} 0`));
});
