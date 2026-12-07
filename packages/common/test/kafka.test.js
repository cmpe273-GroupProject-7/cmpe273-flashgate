import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createKafka, createProducer, createConsumer, validateEnvelope, parseEnvelope, EnvelopeError, ensureTopics, retryMetadata,
} from '../src/kafka.js';

const BROKERS = process.env.TEST_KAFKA_BROKERS ?? process.env.KAFKA_BROKERS ?? 'localhost:29092';

const envelope = (aggregateId, payload = { holdId: aggregateId }) => ({
  eventId: randomUUID(), type: 'booking-created', version: 1,
  occurredAt: new Date().toISOString(), aggregateId, payload,
});

test('validateEnvelope accepts a contract envelope', () => {
  const e = envelope('hold-1');
  assert.equal(validateEnvelope(e), e);
});

test('validateEnvelope rejects missing fields, wrong version and non-object payload', () => {
  const { eventId, ...noId } = envelope('hold-1');
  assert.throws(() => validateEnvelope(noId), EnvelopeError);
  assert.throws(() => validateEnvelope({ ...envelope('h'), version: 2 }), EnvelopeError);
  assert.throws(() => validateEnvelope({ ...envelope('h'), payload: 'x' }), EnvelopeError);
  assert.throws(() => validateEnvelope(null), EnvelopeError);
});

test('parseEnvelope rejects non-JSON', () => {
  assert.throws(() => parseEnvelope(Buffer.from('not json')), EnvelopeError);
  assert.equal(parseEnvelope(Buffer.from(JSON.stringify(envelope('h')))).aggregateId, 'h');
});

let kafka;
before(async () => {
  const probe = createKafka('kafka-test-probe', { brokers: BROKERS, retry: { retries: 0 }, connectionTimeout: 1000, logLevel: 0 });
  const admin = probe.admin();
  try {
    await admin.connect();
    await admin.listTopics();
    kafka = createKafka('kafka-test', { brokers: BROKERS });
  } catch {
    kafka = null;
  } finally {
    await admin.disconnect().catch(() => {});
  }
});

test('producer -> consumer round trip keeps per-key order and commits', async (t) => {
  if (!kafka) return t.skip(`Kafka not reachable at ${BROKERS}`);
  const topic = `test-roundtrip-${randomUUID()}`;
  const sent = [envelope('hold-a'), envelope('hold-a'), envelope('hold-a')];

  const producer = await createProducer('kafka-test-producer', { kafka });
  const consumer = await createConsumer(`kafka-test-${randomUUID()}`, { kafka });
  try {
    await producer.publish(sent.map((event) => ({ topic, event })));
    const received = [];
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for messages')), 20000);
      consumer.run([topic], async ({ event }) => {
        received.push(event.eventId);
        if (received.length === sent.length) { clearTimeout(timer); resolve(); }
      }).catch(reject);
    });
    assert.deepEqual(received, sent.map((e) => e.eventId));
  } finally {
    await consumer.disconnect();
    await producer.disconnect();
  }
});

test('disconnect can be called more than once (shutdown paths may overlap)', async (t) => {
  if (!kafka) return t.skip(`Kafka not reachable at ${BROKERS}`);
  const producer = await createProducer('kafka-test-producer', { kafka });
  const consumer = await createConsumer(`kafka-test-${randomUUID()}`, { kafka });
  await Promise.all([producer.disconnect(), producer.disconnect(), consumer.disconnect()]);
  await consumer.disconnect();
});

test('publish rejects an invalid envelope before sending', async (t) => {
  if (!kafka) return t.skip(`Kafka not reachable at ${BROKERS}`);
  const producer = await createProducer('kafka-test-producer', { kafka });
  try {
    await assert.rejects(producer.publish([{ topic: 'x', event: { nope: true } }]), EnvelopeError);
  } finally {
    await producer.disconnect();
  }
});

// ensureTopics: run at every service start, so it must create, grow, leave alone and survive racing copies.
async function partitionCounts(topics) {
  const admin = kafka.admin();
  await admin.connect();
  try {
    // Same short wait as ensureTopics: right after a grow, Kafka can briefly say the partition is not hosted yet.
    const { topics: meta } = await retryMetadata(() => admin.fetchTopicMetadata({ topics }));
    return Object.fromEntries(meta.map((t) => [t.name, t.partitions.length]));
  } finally {
    await admin.disconnect();
  }
}
// A new topic with exactly this many partitions. Goes through ensureTopics, which waits for leaders without
// tripping on the "does not host this topic-partition" answer Kafka can give right after a create (CI flake).
const createWith = (topic, numPartitions) => ensureTopics(kafka, [{ topic, partitions: numPartitions }]);
function dropAfter(t, topics) {
  t.after(async () => {
    const admin = kafka.admin();
    await admin.connect();
    await admin.deleteTopics({ topics }).catch(() => {});
    await admin.disconnect();
  });
}

test('ensureTopics creates missing topics: 3 partitions by default, or the count asked for', async (t) => {
  if (!kafka) return t.skip(`Kafka not reachable at ${BROKERS}`);
  const a = `test-ensure-${randomUUID()}`;
  const dlq = `${a}.dlq`;
  dropAfter(t, [a, dlq]);
  await ensureTopics(kafka, [{ topic: a }, { topic: dlq, partitions: 1 }]);
  assert.deepEqual(await partitionCounts([a, dlq]), { [a]: 3, [dlq]: 1 });
});

test('ensureTopics grows a topic Kafka auto-created with 1 partition, and never shrinks a bigger one', async (t) => {
  if (!kafka) return t.skip(`Kafka not reachable at ${BROKERS}`);
  const small = `test-ensure-small-${randomUUID()}`;
  const big = `test-ensure-big-${randomUUID()}`;
  dropAfter(t, [small, big]);
  await createWith(small, 1);
  await createWith(big, 5);
  await ensureTopics(kafka, [{ topic: small }, { topic: big }], { partitions: 3 });
  assert.deepEqual(await partitionCounts([small, big]), { [small]: 3, [big]: 5 });
  await ensureTopics(kafka, [{ topic: small }, { topic: big }], { partitions: 3 }); // a restart: nothing to do
  assert.deepEqual(await partitionCounts([small, big]), { [small]: 3, [big]: 5 });
});

test('ensureTopics: several services starting at once all succeed (create and grow races)', async (t) => {
  if (!kafka) return t.skip(`Kafka not reachable at ${BROKERS}`);
  const fresh = `test-ensure-race-new-${randomUUID()}`;
  const old = `test-ensure-race-old-${randomUUID()}`;
  dropAfter(t, [fresh, old]);
  await createWith(old, 1);
  await Promise.all(Array.from({ length: 4 }, () => ensureTopics(kafka, [{ topic: fresh }, { topic: old }], { partitions: 3 })));
  assert.deepEqual(await partitionCounts([fresh, old]), { [fresh]: 3, [old]: 3 });
});

test('retryMetadata asks again while Kafka says the topic is not ready, and only then', async () => {
  const notReady = Object.assign(new Error('This server does not host this topic-partition'), { type: 'UNKNOWN_TOPIC_OR_PARTITION' });
  const noSleep = { sleep: async () => {} };
  let calls = 0;
  assert.equal(await retryMetadata(async () => { if (++calls < 3) throw notReady; return 'ok'; }, noSleep), 'ok');
  assert.equal(calls, 3, 'two "not ready" answers, then the real one');

  calls = 0;
  const other = Object.assign(new Error('auth'), { type: 'SASL_AUTHENTICATION_FAILED' });
  await assert.rejects(retryMetadata(async () => { calls++; throw other; }, noSleep), /auth/);
  assert.equal(calls, 1, 'any other error fails at once');

  calls = 0;
  await assert.rejects(retryMetadata(async () => { calls++; throw notReady; }, { ...noSleep, waitMs: 500, stepMs: 100 }), /does not host/);
  assert.equal(calls, 6, 'gives up after waitMs');
});

test('ensureTopics survives a "not hosted yet" answer right after growing a topic', async () => {
  const notReady = Object.assign(new Error('This server does not host this topic-partition'), { type: 'UNKNOWN_TOPIC_OR_PARTITION' });
  let partitions = 1, grown = false, hiccups = 0;
  const admin = {
    connect: async () => {}, disconnect: async () => {},
    createTopics: async () => false,
    createPartitions: async ({ topicPartitions }) => { partitions = topicPartitions[0].count; grown = true; },
    fetchTopicMetadata: async () => {
      if (grown && hiccups < 2) { hiccups++; throw notReady; } // what CI saw
      return { topics: [{ name: 't', partitions: Array.from({ length: partitions }, (_, i) => ({ partitionId: i })) }] };
    },
  };
  await ensureTopics({ admin: () => admin }, [{ topic: 't' }], { partitions: 3 });
  assert.equal(partitions, 3);
  assert.equal(hiccups, 2);
});

test('ensureTopics survives a "not hosted yet" answer right after creating a topic', async () => {
  // CI flake on PR #124: kafkajs's createTopics({ waitForLeaders: true }) gave up on this answer. ensureTopics must
  // not use that wait, and must wait for the new topic through its own retried metadata read instead.
  const notReady = Object.assign(new Error('This server does not host this topic-partition'), { type: 'UNKNOWN_TOPIC_OR_PARTITION' });
  let created = false, hiccups = 0, createOpts;
  const admin = {
    connect: async () => {}, disconnect: async () => {},
    createTopics: async (opts) => { createOpts = opts; created = true; return true; },
    createPartitions: async () => assert.fail('a new topic needs no grow'),
    fetchTopicMetadata: async () => {
      if (created && hiccups < 2) { hiccups++; throw notReady; }
      return { topics: [{ name: 't', partitions: [0, 1, 2].map((partitionId) => ({ partitionId })) }] };
    },
  };
  await ensureTopics({ admin: () => admin }, [{ topic: 't' }], { partitions: 3 });
  assert.equal(createOpts.waitForLeaders, false, "kafkajs's leader wait gives up on this answer");
  assert.equal(hiccups, 2);
});

test('ensureTopics rejects a bad partition count before touching Kafka', async () => {
  await assert.rejects(ensureTopics({ admin: () => assert.fail('no Kafka call') }, [{ topic: 'x', partitions: 0 }]), /bad partition count/);
});

test('with 3 partitions, each key still arrives in the order it was sent', async (t) => {
  if (!kafka) return t.skip(`Kafka not reachable at ${BROKERS}`);
  const topic = `test-order3-${randomUUID()}`;
  dropAfter(t, [topic]);
  await ensureTopics(kafka, [{ topic }], { partitions: 3 });
  const keys = Array.from({ length: 6 }, (_, i) => `hold-${i}`);
  const sent = keys.flatMap((k) => [envelope(k), envelope(k), envelope(k)]).sort(() => Math.random() - 0.5);
  const producer = await createProducer('kafka-test-producer', { kafka });
  const consumer = await createConsumer(`kafka-test-${randomUUID()}`, { kafka });
  try {
    await producer.publish(sent.map((event) => ({ topic, event })));
    const received = [];
    const partitions = new Set();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for messages')), 20000);
      consumer.run([topic], async ({ event, partition }) => {
        received.push(event);
        partitions.add(partition);
        if (received.length === sent.length) { clearTimeout(timer); resolve(); }
      }).catch(reject);
    });
    for (const k of keys) {
      const ids = (list) => list.filter((e) => e.aggregateId === k).map((e) => e.eventId);
      assert.deepEqual(ids(received), ids(sent), `order kept for ${k}`);
    }
    assert.ok(partitions.size > 1, 'keys were spread over more than one partition');
  } finally {
    await consumer.disconnect();
    await producer.disconnect();
  }
});
