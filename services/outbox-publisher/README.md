# outbox-publisher

- **Owner:** Sukruti
- **Port:** 3009
- **Responsibility:** Transactional outbox publisher: poll the `outbox` table and publish each row to Kafka

Run locally: `npm run dev -w @flashgate/outbox-publisher` (needs `npm install` at repo root and `npm run infra:up`).

## How it works

Services that change state (booking, payment, saga) write an `outbox` row in the **same DB transaction** as the change.
This service then, in one transaction per batch:

1. selects up to `OUTBOX_BATCH_SIZE` waiting rows (`published_at IS NULL AND failed_at IS NULL`), in `id` order,
   `FOR UPDATE SKIP LOCKED`
2. sets aside any row that can never be sent (unknown topic, payload that doesn't make a valid envelope):
   `failed_at = now()`, `last_error = <reason>`, so it can't block the rows behind it
3. publishes the rest to Kafka (topic = `outbox.topic`, key = `outbox.key`, the aggregateId) and waits for the broker ack
4. sets `published_at = now()` on them and commits

If Kafka or the DB fails, the transaction rolls back and the rows are retried (at-least-once; consumers dedupe via
`processed_events`). Run one active publisher (`contracts/events/README.md`); `SKIP LOCKED` still keeps a second copy
from sending a row twice.

`outbox.payload` holds only the inner payload. The message value is the envelope from `contracts/events/README.md`,
built from the row: `eventId` = `event_id`, `type` = `topic`, `aggregateId` = `key`, `occurredAt` = `created_at`,
`version` = 1, so a resend always carries the same `eventId`. Only the six contract topics are accepted.

**Topics and partitions.** At startup, before the first send, the publisher makes sure the six topics exist with
`KAFKA_TOPIC_PARTITIONS` (3) partitions (`ensureTopics` in `@flashgate/common`; the consumers do the same).
Otherwise Kafka's auto-create would make a topic with 1 partition if the publisher starts first, and a second saga
copy would get no partition to read. A topic with fewer partitions is grown; Kafka never shrinks one. Each booking's
events still stay in order, because they all have the same key (holdId) and so the same partition.

## Failure and restart behaviour

Everything the publisher needs is in the `outbox` table, so any crash or restart is safe:

| What fails | What happens |
|---|---|
| The publisher crashes before Kafka accepts a batch | Postgres rolls the transaction back; nothing is marked; the next run sends the rows |
| It crashes after Kafka accepted but before marking | The rows are sent again with the **same `eventId`**; consumers drop the duplicate |
| Postgres restarts or drops a connection | That batch rolls back and is retried on a fresh connection; the process keeps running |
| Kafka restarts | Batches fail and are retried with backoff until Kafka is back; nothing is marked meanwhile |
| A row can never be sent | It stays set aside (`failed_at`) across restarts and is never retried until someone clears it |
| SIGTERM / SIGINT | Finishes the batch in flight, then closes Kafka and Postgres (`startWithCleanup`) |

Tested in `test/publisher.test.js` (connections killed mid-batch) and by restarting the Postgres and Kafka containers
under a running publisher.

To look at set-aside rows: `SELECT id, topic, key, last_error FROM outbox WHERE failed_at IS NOT NULL;`
After fixing the cause, `UPDATE outbox SET failed_at = NULL, last_error = NULL WHERE id = …` sends it again.

## Config

| Env | Default | |
|---|---|---|
| `DATABASE_URL` | `postgres://flashgate:flashgate@localhost:5432/flashgate` | |
| `KAFKA_BROKERS` | `localhost:29092` | |
| `KAFKA_TOPIC_PARTITIONS` | `3` | partitions per event topic; set it the same for every service. Raise it to run more consumer copies; it can't be lowered |
| `OUTBOX_BATCH_SIZE` | `100` | rows per transaction; a full batch polls again immediately |
| `OUTBOX_POLL_MS` | `200` | wait when the outbox is empty |

## Metrics

| Metric | Type | Meaning |
|---|---|---|
| `outbox_published_total{topic}` | counter | rows published |
| `outbox_publish_errors_total` | counter | batches rolled back (Kafka/DB failure) |
| `outbox_failed_rows_total{topic}` | counter | rows set aside because they can never be sent |
| `outbox_failed_rows` | gauge | rows set aside right now (read from the table, so correct after a restart) |
| `outbox_unpublished_rows` | gauge | backlog (set-aside rows excluded) |
| `outbox_lag_seconds` | gauge | age of the oldest waiting row |

## Tests

`npm test -w @flashgate/outbox-publisher`. Tests load `contracts/db/schema.sql`, then use a private copy of `outbox`
in a throwaway schema (emptied before each test), so they never touch real rows. They skip when Postgres/Kafka aren't reachable; point them elsewhere with `TEST_DATABASE_URL` /
`TEST_KAFKA_BROKERS`.

## Status
- [x] Skeleton running
- [x] Core logic
- [x] Tests
- [ ] Metrics & dashboard panel
