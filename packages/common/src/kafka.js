import kafkajs, { Kafka, Partitioners, logLevel } from 'kafkajs';

// kafkajs is CommonJS; this one is only reachable through the default export.
const { ConfigResourceTypes } = kafkajs;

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

/** Partitions for the event topics: up to this many copies of a consumer (e.g. 2 sagas) can work at once. */
export const DEFAULT_PARTITIONS = 3;

// Metadata answers Kafka gives for a moment after a topic is created or grown, before every part of the broker
// knows the new partitions. Asking again shortly after gets the real answer.
const METADATA_NOT_READY = new Set(['UNKNOWN_TOPIC_OR_PARTITION', 'LEADER_NOT_AVAILABLE']);
const errorType = (err) => err?.type ?? err?.originalError?.type ?? err?.cause?.type;

/**
 * Runs `fetch` again every `stepMs` while Kafka says the topic metadata is not ready yet, for at most `waitMs`.
 * Any other error, or still not ready after `waitMs`, is thrown.
 */
export async function retryMetadata(fetch, { waitMs = 5000, stepMs = 100, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let waited = 0; ; waited += stepMs) {
    try {
      return await fetch();
    } catch (err) {
      if (!METADATA_NOT_READY.has(errorType(err)) || waited >= waitMs) throw err;
      await sleep(stepMs);
    }
  }
}

/**
 * Makes sure each topic exists with at least `partitions` partitions, and waits for leaders. Safe on every
 * restart and from several services starting at once:
 * - a missing topic is created with that many partitions;
 * - an existing topic with fewer (e.g. auto-created by Kafka with 1) is grown; Kafka can't shrink, so more is left alone.
 * Call it at startup, before producing or subscribing, so Kafka's auto-create (1 partition) never wins the race.
 * Growing a topic moves where new messages for a key land, so a key's order is only kept for messages sent
 * after the change; do it when nothing is in flight (first deploy, or a quiet moment).
 *
 *   await ensureTopics(kafka, [{ topic: 'booking-created' }, { topic: 'booking-created.dlq', partitions: 1 }])
 *
 * A spec may carry `config` (topic settings, e.g. { 'retention.ms': 2592000000 }): set on create, and applied to an
 * existing topic too, so a setting introduced later reaches topics created before it.
 */
export async function ensureTopics(kafka, specs, {
  partitions = Number(process.env.KAFKA_TOPIC_PARTITIONS ?? DEFAULT_PARTITIONS),
  metadataWaitMs = 5000,
} = {}) {
  const want = new Map(specs.map(({ topic, partitions: p }) => [topic, p ?? partitions]));
  for (const [topic, count] of want) {
    if (!Number.isInteger(count) || count < 1) throw new Error(`bad partition count ${count} for ${topic}`);
  }
  const admin = kafka.admin();
  await admin.connect();
  try {
    // Already-existing topics are skipped by Kafka (kafkajs returns false instead of throwing).
    // No waitForLeaders: kafkajs's own wait only retries LEADER_NOT_AVAILABLE and gives up on the "does not host
    // this topic-partition" answer a broker can give right after a create. The metadata read below waits for
    // leaders instead (kafkajs throws while any partition has none) and retries both answers.
    await admin.createTopics({ waitForLeaders: false, topics: [...want].map(([topic, numPartitions]) => ({ topic, numPartitions })) });
    // Right after a create or a grow, Kafka can briefly answer "does not host this topic-partition": ask again.
    const counts = async () => new Map((await retryMetadata(
      () => admin.fetchTopicMetadata({ topics: [...want.keys()] }), { waitMs: metadataWaitMs },
    )).topics.map((t) => [t.name, t.partitions.length]));
    const short = (have) => [...want].filter(([topic, count]) => (have.get(topic) ?? 0) < count);
    const grow = short(await counts());
    if (grow.length > 0) {
      try {
        await admin.createPartitions({ topicPartitions: grow.map(([topic, count]) => ({ topic, count })) });
      } catch (err) {
        // Another service grew it at the same moment ("already has N partitions"); the check below decides.
        if (err.type !== 'INVALID_PARTITIONS') throw err;
      }
      // When another service did the grow, this broker's metadata can lag behind it for a moment, so poll
      // briefly before deciding the topic really is short.
      let still = short(await counts());
      for (let waited = 0; still.length > 0 && waited < metadataWaitMs; waited += 100) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        still = short(await counts());
      }
      if (still.length > 0) throw new Error(`topics still below their partition count: ${still.map(([t]) => t).join(', ')}`);
    }
    // Topic settings. alterConfigs replaces the topic's dynamic settings with exactly these, which is what we want
    // for topics only FlashGate configures; running it again with the same values changes nothing.
    const withConfig = specs.filter((s) => s.config && Object.keys(s.config).length > 0);
    if (withConfig.length > 0) {
      await admin.alterConfigs({
        validateOnly: false,
        resources: withConfig.map((s) => ({
          type: ConfigResourceTypes.TOPIC,
          name: s.topic,
          configEntries: Object.entries(s.config).map(([name, value]) => ({ name, value: String(value) })),
        })),
      });
    }
  } finally {
    await admin.disconnect();
  }
}

/** Wraps a disconnect so shutdown paths can call it more than once; later calls get the first promise. */
function once(fn) {
  let result;
  return () => (result ??= fn());
}
