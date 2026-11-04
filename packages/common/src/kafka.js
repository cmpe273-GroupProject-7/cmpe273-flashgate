import { Kafka, Partitioners, logLevel } from 'kafkajs';

const ENVELOPE_FIELDS = ['eventId', 'type', 'version', 'occurredAt', 'aggregateId', 'payload'];

export class EnvelopeError extends Error {}

/** Throws EnvelopeError unless `event` follows the envelope in contracts/events/README.md. */
export function validateEnvelope(event) {
  if (!event || typeof event !== 'object') throw new EnvelopeError('event must be an object');
  for (const field of ENVELOPE_FIELDS) {
    if (event[field] === undefined || event[field] === null) throw new EnvelopeError(`missing ${field}`);
  }
  if (event.version !== 1) throw new EnvelopeError(`unsupported version ${event.version}`);
  if (typeof event.payload !== 'object') throw new EnvelopeError('payload must be an object');
  return event;
}

export function parseEnvelope(value) {
  let event;
  try {
    event = JSON.parse(value.toString());
  } catch {
    throw new EnvelopeError('message is not JSON');
  }
  return validateEnvelope(event);
}

export function createKafka(clientId, { brokers = process.env.KAFKA_BROKERS ?? 'localhost:29092', ...config } = {}) {
  return new Kafka({
    clientId,
    brokers: brokers.split(',').map((b) => b.trim()),
    logLevel: logLevel.WARN,
    ...config,
  });
}

/**
 * Connected producer. `publish([{ topic, event }])` sends envelopes keyed by aggregateId and resolves only
 * after every in-sync replica acked, so callers can safely mark the work done afterwards.
 */
export async function createProducer(clientId, { kafka = createKafka(clientId) } = {}) {
  const producer = kafka.producer({
    idempotent: true,
    maxInFlightRequests: 1,
    allowAutoTopicCreation: true,
    createPartitioner: Partitioners.DefaultPartitioner,
  });
  await producer.connect();

  return {
    async publish(items) {
      if (items.length === 0) return;
      const byTopic = new Map();
      for (const { topic, event } of items) {
        validateEnvelope(event);
        if (!byTopic.has(topic)) byTopic.set(topic, []);
        byTopic.get(topic).push({ key: String(event.aggregateId), value: JSON.stringify(event) });
      }
      await producer.sendBatch({
        acks: -1,
        topicMessages: [...byTopic].map(([topic, messages]) => ({ topic, messages })),
      });
    },
    disconnect: once(() => producer.disconnect()),
  };
}

/**
 * Connected consumer. `run(topics, handler)` calls `handler({ topic, partition, offset, event })` per message
 * and commits the offset only after the handler resolves; if it throws, the message is redelivered.
 */
export async function createConsumer(groupId, { kafka = createKafka(groupId), fromBeginning = true } = {}) {
  const consumer = kafka.consumer({ groupId, allowAutoTopicCreation: true });
  await consumer.connect();

  return {
    async run(topics, handler) {
      await consumer.subscribe({ topics, fromBeginning });
      await consumer.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message }) => {
          const event = parseEnvelope(message.value);
          await handler({ topic, partition, offset: message.offset, event });
          await consumer.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
        },
      });
    },
    disconnect: once(() => consumer.disconnect()),
  };
}

/** Wraps a disconnect so shutdown paths can call it more than once; later calls get the first promise. */
function once(fn) {
  let result;
  return () => (result ??= fn());
}
