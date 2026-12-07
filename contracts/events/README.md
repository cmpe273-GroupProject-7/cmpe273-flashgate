# Kafka events (v1, frozen)

Every message uses this envelope; `payload` is defined per topic in the sibling `.json` schemas.

```json
{ "eventId": "uuid", "type": "booking-created", "version": 1,
  "occurredAt": "2026-11-10T18:00:00Z", "aggregateId": "<holdId>", "payload": { } }
```
- Message key = `aggregateId` (keeps per-booking ordering within a partition). `aggregateId` = `payload.holdId` = outbox `key`.
- Two fields are named `eventId`. The envelope `eventId` is the message's own UUID and the only dedupe key; `payload.eventId` is the concert (`events.id`). Never dedupe on `payload.eventId`.
- Consumers MUST be idempotent: record `(consumer, eventId)` in `processed_events` in the same transaction as the side effect. If the side effect is not in Postgres (e.g. Redis), record the `eventId` atomically in that same store, or make the side effect safe to repeat.
- Retries: a failing handler is retried 5 times with exponential backoff and jitter (about 1s, 2s, 4s, 8s, 16s), then the message is published unchanged to `<topic>.dlq`. A malformed message (not JSON, or not a valid envelope) goes to `<topic>.dlq` straight away. DLQ copies carry headers `dlq-consumer`, `dlq-error`, `dlq-attempts`, `dlq-original` (topic/partition/offset) and `dlq-failed-at`. Attempts are counted in `consumer_attempts` before each try, so the limit also holds when a message crashes the consumer process. `startIdempotentConsumer()` in `packages/common` does all of this. DLQ topics have 1 partition and are kept 30 days (`DLQ_RETENTION_MS`); a parked message is listed and sent back to its original topic, unchanged, with `npm run dlq` (`docs/runbooks/dlq.md`). Replay is safe because consumers dedupe on `eventId`.
- `ticketIds` are `tickets.id` (BIGINT) sent as text, e.g. `"101"`. Keep and compare them as text.
- Topics are created by the services at startup (`ensureTopics` in `packages/common`), not by Kafka's auto-create: each event topic with `KAFKA_TOPIC_PARTITIONS` partitions (default 3, so several copies of a consumer share the work), each `<topic>.dlq` with 1. A topic with fewer partitions is grown; Kafka never shrinks one. Ordering only matters per booking, which the key guarantees for any partition count.

### Outbox

- `outbox.payload` holds only the inner payload. The publisher builds the envelope: `eventId` = `event_id`, `type` = `topic`, `aggregateId` = `key`, `occurredAt` = `created_at`, `version` = 1. A resend reuses `event_id`; never generate a new one.
- Run exactly one active outbox-publisher. Two active publishers can send one booking's events out of order.

| Topic | Published by | Consumed by |
|---|---|---|
| `booking-created` | booking (via outbox) | saga, projector |
| `payment-requested` | booking (via outbox), on `POST /bookings/{holdId}/pay` | saga |
| `payment-succeeded` | payment (via outbox) | saga, notification |
| `payment-failed` | payment (via outbox) | saga, notification |
| `inventory-released` | inventory (via outbox) | projector, notification, saga |
| `booking-confirmed` | saga (via outbox) | projector, notification |

## Booking flow (who emits what)

1. `POST /bookings/reserve` -> booking writes the hold + `booking-created` in one transaction.
2. `POST /bookings/{holdId}/pay` -> booking moves the hold `HELD -> PAYMENT_PENDING` and writes `payment-requested` in one transaction.
3. saga consumes `payment-requested` and calls payment with `payload.idempotencyKey` (the client's `Idempotency-Key` on `/pay`), so a redelivered event never charges twice.
4. payment writes `payment-succeeded` or `payment-failed`.
5. saga confirms the hold and emits `booking-confirmed`, or releases it (inventory emits `inventory-released`, reason `PAYMENT_FAILED`).

A hold still `HELD` past `expires_at` is released by the expiry worker (`inventory-released`, reason `EXPIRED`). A `PAYMENT_PENDING` hold is never expired by the worker; the saga owns it and releases it on `payment-failed` (reason `PAYMENT_FAILED`). On its own payment timeout the saga first asks payment to cancel, while the seats stay held: if the cancel wins, the saga releases the hold (reason `PAYMENT_TIMEOUT`); if payment had already succeeded before its deadline, the saga confirms instead. Payment never completes a charge after the deadline, so a late payment cannot charge someone whose seats were given away.

`booking-created.queueToken` (optional, added after v1) is the waiting-room queue token from the admission token's `qt` claim. The saga uses it to call `POST /admission/release` once the booking is confirmed or released, so the next person in line is admitted without waiting for the slot to time out (#117). Events without it are fine: that slot times out by itself.

Release reasons the saga sends in the `/release` body (copied by inventory into `inventory-released.reason`): `PAYMENT_FAILED`, `PAYMENT_TIMEOUT`. `userId` on `payment-*` and `inventory-released` is optional and lets notification address the user.
