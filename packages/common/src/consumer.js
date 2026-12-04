import client from 'prom-client';
import { createKafka, parseEnvelope, EnvelopeError, ensureTopics } from './kafka.js';
import { withTransaction } from './db.js';

/**
 * Idempotent Kafka consumer with retries and a DLQ (S2). Every consumer (saga, notification, projector) uses it:
 *
 *   const consumer = await startIdempotentConsumer({
 *     groupId: 'saga', topics: ['booking-created', 'payment-succeeded'], pool,
 *     handler: async ({ event, tx }) => { await tx.query(...) },   // tx = the same transaction as processed_events
 *   });
 *   startWithCleanup(app, SERVICE, PORT, () => consumer.stop());
 *
 * Per message, following contracts/events/README.md:
 *  1. Not JSON / not a valid envelope -> straight to `<topic>.dlq` (retrying can't help).
 *  2. Already in processed_events for this consumer -> skip (a redelivery or a resend from the outbox).
 *  3. Count the attempt in consumer_attempts *before* running the handler, in its own statement, so the count
 *     survives a crash. A message that keeps killing the process still reaches the DLQ after the limit.
 *  4. Run the handler and insert into processed_events in ONE transaction: both happen or neither.
 *  5. On failure: wait (exponential backoff, equal jitter, heartbeats so Kafka keeps the partition), then retry.
 *     After `maxRetries` retries the original message goes to `<topic>.dlq` with dlq-* headers.
 *  6. Commit the Kafka offset only after the message is handled, skipped or in the DLQ.
 *
 * `dedupe: false` is for consumers whose side effect is not in Postgres (projector -> Redis): they handle
 * duplicates themselves and get no `tx`. Attempts are still counted in Postgres, so `pool` is always required.
 */

const SKIPPED = Symbol('skipped');

/** Wait before retry number `retry` (1, 2, ...): half of base*2^(retry-1) (capped) plus a random half. */
export function backoffMs(retry, { baseMs = 1000, capMs = 16000, random = Math.random } = {}) {
  const exp = Math.min(capMs, baseMs * 2 ** (retry - 1));
  return exp / 2 + random() * (exp / 2);
}

// One round trip: is it already processed? If not, count this attempt. A message already sent to the DLQ is
// not counted again (dlq_at), so a crash between the DLQ send and the offset commit doesn't restart the count.
const CLAIM = `
  WITH done AS (
    SELECT 1 FROM processed_events WHERE $3 AND consumer = $1 AND event_id = $2
  ), attempt AS (
    INSERT INTO consumer_attempts AS a (consumer, event_id, attempts)
    SELECT $1, $2, 1 WHERE NOT EXISTS (SELECT 1 FROM done)
    ON CONFLICT (consumer, event_id) DO UPDATE
      SET attempts = a.attempts + 1, updated_at = now()
      WHERE a.dlq_at IS NULL
    RETURNING attempts, last_error
  )
  SELECT EXISTS (SELECT 1 FROM done) AS processed,
         (SELECT attempts FROM attempt) AS attempts,
         (SELECT last_error FROM attempt) AS last_error,
         EXISTS (SELECT 1 FROM consumer_attempts WHERE consumer = $1 AND event_id = $2 AND dlq_at IS NOT NULL) AS in_dlq`;

function defaultLog(groupId) {
  return (level, msg, extra = {}) =>
    console.log(JSON.stringify({ ts: new Date().toISOString(), service: groupId, level, msg, ...extra }));
}

function consumerMetrics(registry, groupId, pool, topics = []) {
  if (!registry) return null; // pass the registry from createApp() to get /metrics
  const m = {
    dlq: new client.Counter({ name: 'dlq_messages_total', help: 'Messages sent to a DLQ topic', labelNames: ['topic', 'consumer'], registers: [registry] }),
    duplicates: new client.Counter({ name: 'consumer_duplicates_skipped_total', help: 'Messages skipped because they were already processed', labelNames: ['consumer'], registers: [registry] }),
    retries: new client.Counter({ name: 'consumer_retries_total', help: 'Handler retries after a failure', labelNames: ['consumer'], registers: [registry] }),
    duration: new client.Histogram({
      name: 'consumer_handle_duration_seconds', help: 'Time to handle one message (handler + bookkeeping)', labelNames: ['consumer'],
      buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5], registers: [registry],
    }),
  };
  // Start every counter at 0 for this consumer (and each of its topics). A labelled counter has no sample until its
  // first inc(), so dashboards and alerts would show "No data" instead of 0 until the first duplicate/retry/DLQ.
  m.duplicates.inc({ consumer: groupId }, 0);
  m.retries.inc({ consumer: groupId }, 0);
  for (const topic of topics) m.dlq.inc({ topic, consumer: groupId }, 0);
  // Read from the table on every scrape, so they are right after a restart.
  new client.Gauge({
    name: 'consumer_failing_messages', help: 'Messages that failed at least once and are not handled or in the DLQ yet', labelNames: ['consumer'], registers: [registry],
    async collect() {
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM consumer_attempts WHERE consumer = $1 AND dlq_at IS NULL AND last_error IS NOT NULL', [groupId]);
      this.set({ consumer: groupId }, rows[0].n);
    },
  });
  new client.Gauge({
    name: 'consumer_dlq_messages', help: 'Messages this consumer has sent to the DLQ (kept until someone clears them)', labelNames: ['consumer'], registers: [registry],
    async collect() {
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM consumer_attempts WHERE consumer = $1 AND dlq_at IS NOT NULL', [groupId]);
      this.set({ consumer: groupId }, rows[0].n);
    },
  });
  return m;
}

export async function startIdempotentConsumer({
  groupId,
  topics,
  handler,
  pool,
  kafka = createKafka(groupId),
  dedupe = true,
  maxRetries = Number(process.env.CONSUMER_MAX_RETRIES ?? 5),
  retryBaseMs = Number(process.env.CONSUMER_RETRY_BASE_MS ?? 1000),
  retryCapMs = Number(process.env.CONSUMER_RETRY_CAP_MS ?? 16000),
  heartbeatEveryMs = 2000,
  fromBeginning = true,
  partitions, // default: KAFKA_TOPIC_PARTITIONS or 3 (see ensureTopics)
  registry,
  log = defaultLog(groupId),
}) {
  if (!groupId || !topics?.length || !handler || !pool) throw new Error('groupId, topics, handler and pool are required');
  const maxAttempts = maxRetries + 1;
  const metrics = consumerMetrics(registry, groupId, pool, topics);

  // A service usually starts before anyone has written to its topics. Subscribing to a topic that doesn't exist
  // yet fails while Kafka is still creating it, so create the topics and their DLQs first and wait for leaders.
  // Topics get KAFKA_TOPIC_PARTITIONS (3) partitions so several copies of a consumer share the work; DLQs need 1.
  // Safe on every restart: existing topics are only grown, never recreated.
  // DLQ topics are kept for DLQ_RETENTION_MS (default 30 days) instead of the broker's 7, so a parked message is
  // still there to replay (npm run dlq) after the cause is found and fixed.
  const dlqConfig = { 'retention.ms': Number(process.env.DLQ_RETENTION_MS ?? 30 * 24 * 3600 * 1000) };
  await ensureTopics(kafka, [...topics.map((topic) => ({ topic })), ...topics.map((t) => ({ topic: `${t}.dlq`, partitions: 1, config: dlqConfig }))],
    { partitions });

  const dlqProducer = kafka.producer({ idempotent: true, maxInFlightRequests: 1, allowAutoTopicCreation: true });
  const consumer = kafka.consumer({ groupId, allowAutoTopicCreation: true });
  await dlqProducer.connect();
  await consumer.connect();
  await consumer.subscribe({ topics, fromBeginning });

  async function toDlq({ topic, partition, message }, error, attempts) {
    await dlqProducer.send({
      topic: `${topic}.dlq`,
      acks: -1,
      messages: [{
        key: message.key,
        value: message.value, // the original bytes, unchanged
        headers: {
          ...message.headers,
          'dlq-consumer': groupId,
          'dlq-error': String(error).slice(0, 1000),
          'dlq-attempts': String(attempts),
          'dlq-original': `${topic}/${partition}/${message.offset}`,
          'dlq-failed-at': new Date().toISOString(),
        },
      }],
    });
    metrics?.dlq.inc({ topic, consumer: groupId });
    log('error', 'message sent to DLQ', { topic, partition, offset: message.offset, attempts, error: String(error) });
  }

  async function waitWithHeartbeat(ms, heartbeat) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, Math.min(heartbeatEveryMs, until - Date.now())));
      await heartbeat();
    }
  }

  async function runHandler(event, ctx) {
    if (!dedupe) return handler({ ...ctx, event, tx: null });
    return withTransaction(pool, async (tx) => {
      const { rowCount } = await tx.query(
        'INSERT INTO processed_events (consumer, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [groupId, event.eventId],
      );
      if (rowCount === 0) return SKIPPED; // another copy of this consumer handled it meanwhile
      await handler({ ...ctx, event, tx });
      return undefined;
    });
  }

  await consumer.run({
    autoCommit: false,
    eachMessage: async ({ topic, partition, message, heartbeat }) => {
      const commit = () => consumer.commitOffsets([{ topic, partition, offset: (BigInt(message.offset) + 1n).toString() }]);
      const endTimer = metrics?.duration.startTimer({ consumer: groupId });
      try {
        let event;
        try {
          event = parseEnvelope(message.value);
        } catch (err) {
          if (!(err instanceof EnvelopeError)) throw err;
          await toDlq({ topic, partition, message }, `invalid envelope: ${err.message}`, 0);
          return await commit();
        }
        const key = [groupId, event.eventId];

        for (;;) {
          const { rows: [claim] } = await pool.query(CLAIM, [...key, dedupe]);
          if (claim.processed) {
            metrics?.duplicates.inc({ consumer: groupId });
            return await commit();
          }
          if (claim.in_dlq) return await commit(); // sent to the DLQ before a crash; don't send it again
          if (claim.attempts > maxAttempts) {
            // The limit was reached on earlier deliveries (e.g. the message kept crashing the process).
            await toDlq({ topic, partition, message }, claim.last_error ?? 'gave up after repeated crashes', claim.attempts - 1);
            await pool.query('UPDATE consumer_attempts SET dlq_at = now(), updated_at = now() WHERE consumer = $1 AND event_id = $2', key);
            return await commit();
          }
          try {
            const result = await runHandler(event, { topic, partition, offset: message.offset, attempt: claim.attempts });
            if (result === SKIPPED) metrics?.duplicates.inc({ consumer: groupId });
            await pool.query('DELETE FROM consumer_attempts WHERE consumer = $1 AND event_id = $2', key);
            return await commit();
          } catch (err) {
            await pool.query(
              'UPDATE consumer_attempts SET last_error = $3, updated_at = now() WHERE consumer = $1 AND event_id = $2',
              [...key, String(err?.message ?? err).slice(0, 1000)],
            );
            if (claim.attempts >= maxAttempts) {
              // Send first, then mark: a crash in between means a second DLQ copy, never a lost message.
              await toDlq({ topic, partition, message }, err?.message ?? err, claim.attempts);
              await pool.query('UPDATE consumer_attempts SET dlq_at = now(), updated_at = now() WHERE consumer = $1 AND event_id = $2', key);
              return await commit();
            }
            metrics?.retries.inc({ consumer: groupId });
            log('warn', 'handler failed, will retry', { topic, offset: message.offset, attempt: claim.attempts, error: err?.message });
            await waitWithHeartbeat(backoffMs(claim.attempts, { baseMs: retryBaseMs, capMs: retryCapMs }), heartbeat);
          }
        }
      } finally {
        endTimer?.();
      }
    },
  });

  let stopping;
  return {
    /** Finish the message in flight, leave the group, close the DLQ producer. Safe to call more than once. */
    stop: () => (stopping ??= (async () => {
      await consumer.disconnect();
      await dlqProducer.disconnect();
    })()),
  };
}
