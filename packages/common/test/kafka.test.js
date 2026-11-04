import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createKafka, createProducer, createConsumer, validateEnvelope, parseEnvelope, EnvelopeError,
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
