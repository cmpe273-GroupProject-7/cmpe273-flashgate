import { validateEnvelope, withTransaction } from '@flashgate/common';

/** The topics in contracts/events/README.md. A row for any other topic would create a topic nobody reads. */
export const TOPICS = new Set([
  'booking-created', 'payment-requested', 'payment-succeeded', 'payment-failed', 'inventory-released', 'booking-confirmed',
]);

const SELECT_BATCH = `
  SELECT id, event_id, topic, key, payload, created_at
  FROM outbox
  WHERE published_at IS NULL AND failed_at IS NULL
  ORDER BY id
  LIMIT $1
  FOR UPDATE SKIP LOCKED`;

/**
 * The Kafka message for an outbox row. Writers store only the inner payload; the envelope comes from the
 * row's own columns, so a resend always carries the same eventId (contracts/events/README.md, Outbox).
 */
export function toEnvelope(row) {
  return {
    eventId: row.event_id,
    type: row.topic,
    version: 1,
    occurredAt: new Date(row.created_at).toISOString(),
    aggregateId: row.key,
    payload: row.payload,
  };
}

/**
 * Keep a dropped Postgres connection (DB restart, network blip) from crashing the process. A connection that
 * dies while in use emits 'error'; without a listener Node treats it as uncaught. The batch using it fails and
 * rolls back as usual, and the loop retries on a fresh connection.
 */
export function survivePostgresDrops(pool, onError = () => {}) {
  pool.on('connect', (client) => client.on('error', onError));
  return pool;
}

/** Why a row can never be published (retrying won't help), or null if it is fine. */
export function rowProblem(row, topics = TOPICS) {
  if (!topics.has(row.topic)) return `unknown topic "${row.topic}"`;
  try {
    validateEnvelope(toEnvelope(row));
  } catch (err) {
    return `invalid envelope: ${err.message}`;
  }
  return null;
}

/**
 * Publish up to `batchSize` waiting rows in id order and mark them published, all in one transaction.
 * Rows are marked only after Kafka acked; if Kafka fails the transaction rolls back and the rows are retried
 * next time (at-least-once). A row that can never be sent (unknown topic, bad payload) is set aside with
 * failed_at + last_error instead of blocking every row behind it. SKIP LOCKED keeps a standby publisher from
 * sending a row twice. Returns { published, failed } (rows).
 */
export async function publishBatch(pool, producer, { batchSize = 100, topics = TOPICS } = {}) {
  // withTransaction rolls back on any throw and discards a connection that died mid-batch.
  // If the process itself dies, Postgres rolls the open transaction back: nothing is marked, rows are resent.
  return withTransaction(pool, async (tx) => {
    const { rows } = await tx.query(SELECT_BATCH, [batchSize]);
    const published = [];
    const failed = [];
    for (const row of rows) {
      const problem = rowProblem(row, topics);
      if (problem) {
        await tx.query('UPDATE outbox SET failed_at = now(), last_error = $2 WHERE id = $1', [row.id, problem]);
        failed.push({ ...row, last_error: problem });
      } else {
        published.push(row);
      }
    }
    if (published.length > 0) {
      await producer.publish(published.map((row) => ({ topic: row.topic, event: toEnvelope(row) })));
      await tx.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])', [published.map((r) => r.id)]);
    }
    return { published, failed };
  });
}
