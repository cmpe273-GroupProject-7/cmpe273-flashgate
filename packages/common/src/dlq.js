import { randomUUID } from 'node:crypto';

/**
 * Inspect and replay messages that a consumer parked in a DLQ (see consumer.js: after maxRetries, or straight away
 * for an invalid envelope, the original message goes to `<topic>.dlq` with dlq-* headers, and the consumer marks
 * it in consumer_attempts.dlq_at).
 *
 *   listDlq(pool, { consumer })                       -> what is parked, newest first (from Postgres)
 *   replayDlq({ kafka, pool, consumer, eventIds })    -> send those messages back to their original topic
 *
 * Replay is safe to repeat and safe for other consumers of the same topic:
 * - every consumer drops an eventId it already handled (processed_events), so only the consumer that parked it
 *   does any work;
 * - the consumer also skips a message it has marked as sent to the DLQ (so a crash cannot DLQ it twice), so replay
 *   first clears that mark for this consumer, then republishes the original bytes, key and headers;
 * - if the handler still fails, the message is parked again and nothing is lost.
 */

/** Parked messages for one consumer (or all), newest first, with what the outbox knows about them. */
export async function listDlq(pool, { consumer, limit = 100 } = {}) {
  const { rows } = await pool.query(
    `SELECT a.consumer, a.event_id, a.attempts, a.last_error, a.dlq_at, o.topic, o.key
     FROM consumer_attempts a LEFT JOIN outbox o ON o.event_id = a.event_id
     WHERE a.dlq_at IS NOT NULL AND ($1::text IS NULL OR a.consumer = $1)
     ORDER BY a.dlq_at DESC LIMIT $2`,
    [consumer ?? null, limit],
  );
  return rows;
}

const header = (message, name) => message.headers?.[name]?.toString();

/** Reads every message currently in the given topics (earliest to the current end), then stops. */
async function readAll(kafka, topics) {
  const admin = kafka.admin();
  await admin.connect();
  let ends;
  try {
    ends = new Map();
    for (const topic of topics) {
      let offsets;
      try { offsets = await admin.fetchTopicOffsets(topic); } catch { continue; } // deleted meanwhile: nothing to read
      for (const p of offsets) {
        if (Number(p.high) > Number(p.low)) ends.set(`${topic}/${p.partition}`, Number(p.high) - 1);
      }
    }
  } finally {
    await admin.disconnect();
  }
  if (ends.size === 0) return [];
  const groupId = `dlq-reader-${randomUUID()}`;
  const consumer = kafka.consumer({ groupId, allowAutoTopicCreation: false });
  const out = [];
  await consumer.connect();
  try {
    // Only topics that hold messages: an empty or vanished topic is never subscribed to.
    await consumer.subscribe({ topics: [...new Set([...ends.keys()].map((k) => k.slice(0, k.lastIndexOf('/'))))], fromBeginning: true });
    await new Promise((resolve, reject) => {
      const left = new Set(ends.keys());
      const timer = setTimeout(() => reject(new Error(`timed out reading ${topics.join(', ')}`)), 30000);
      consumer.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message }) => {
          out.push({ topic, partition, message });
          const k = `${topic}/${partition}`;
          if (Number(message.offset) >= ends.get(k)) left.delete(k);
          if (left.size === 0) { clearTimeout(timer); resolve(); }
        },
      }).catch(reject);
    });
  } finally {
    await consumer.disconnect();
    // The reader group is throwaway: remove it so it does not pile up on the broker.
    const a = kafka.admin();
    await a.connect().then(() => a.deleteGroups([groupId])).catch(() => {}).finally(() => a.disconnect());
  }
  return out;
}

/**
 * Sends parked messages of `consumer` back to their original topics.
 * eventIds: the ones to replay; omit (with all: true) to replay everything this consumer parked.
 * dryRun: find and report, change nothing. Returns { replayed: [...], notFound: [...] }.
 */
export async function replayDlq({ kafka, pool, consumer, eventIds, all = false, topics, dryRun = false, log = () => {} }) {
  if (!consumer) throw new Error('consumer is required (whose parked messages to replay)');
  if (!all && !eventIds?.length) throw new Error('give eventIds, or all: true');
  const rows = await listDlq(pool, { consumer, limit: 100000 });
  const parked = rows.map((r) => r.event_id);
  const wanted = new Set(all ? parked : eventIds.filter((id) => parked.includes(id)));
  const notParked = all ? [] : eventIds.filter((id) => !parked.includes(id));

  // Which DLQ topics to read: the given ones; else the DLQs of the topics the outbox knows these events came from;
  // only when an event's topic is unknown (not from the outbox), every DLQ topic.
  let dlqTopics = topics?.map((t) => (t.endsWith('.dlq') ? t : `${t}.dlq`));
  if (!dlqTopics) {
    const known = rows.filter((r) => wanted.has(r.event_id));
    if (known.length > 0 && known.every((r) => r.topic)) dlqTopics = [...new Set(known.map((r) => `${r.topic}.dlq`))];
    else {
      const admin = kafka.admin();
      await admin.connect();
      dlqTopics = (await admin.listTopics().finally(() => admin.disconnect())).filter((t) => t.endsWith('.dlq'));
    }
  }
  if (wanted.size === 0) return { replayed: [], wouldReplay: [], notFound: notParked };

  // The newest copy of each wanted message that this consumer parked.
  const found = new Map();
  for (const { topic, message } of await readAll(kafka, dlqTopics)) {
    if (header(message, 'dlq-consumer') !== consumer) continue;
    let eventId;
    try { eventId = JSON.parse(message.value.toString()).eventId; } catch { continue; } // not JSON: cannot be matched
    if (!wanted.has(eventId)) continue;
    const original = (header(message, 'dlq-original') ?? '').split('/')[0] || topic.replace(/\.dlq$/, '');
    found.set(eventId, { eventId, dlqTopic: topic, original, message });
  }
  const notFound = [...notParked, ...[...wanted].filter((id) => !found.has(id))];
  const replayed = [...found.values()].map(({ eventId, original, dlqTopic }) => ({ eventId, topic: original, from: dlqTopic }));
  if (dryRun || found.size === 0) return { replayed: dryRun ? [] : replayed, wouldReplay: dryRun ? replayed : [], notFound };

  const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
  await producer.connect();
  try {
    for (const { eventId, original, message } of found.values()) {
      // Clear the "sent to DLQ" mark first, or the consumer would skip the replayed message. If the send below
      // fails, the message is still in the DLQ and can be replayed again.
      await pool.query('DELETE FROM consumer_attempts WHERE consumer = $1 AND event_id = $2 AND dlq_at IS NOT NULL', [consumer, eventId]);
      const headers = Object.fromEntries(Object.entries(message.headers ?? {}).filter(([k]) => !k.startsWith('dlq-')));
      await producer.send({
        topic: original,
        acks: -1,
        messages: [{ key: message.key, value: message.value, headers: { ...headers, 'dlq-replayed-at': new Date().toISOString() } }],
      });
      log('info', 'replayed from DLQ', { consumer, eventId, topic: original });
    }
  } finally {
    await producer.disconnect();
  }
  return { replayed, wouldReplay: [], notFound };
}
