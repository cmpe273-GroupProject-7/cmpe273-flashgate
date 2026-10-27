# Kafka events (v1)

Every message uses this envelope; `payload` is defined per topic in the sibling `.json` schemas.

```json
{ "eventId": "uuid", "type": "booking-created", "version": 1,
  "occurredAt": "2026-11-10T18:00:00Z", "aggregateId": "<holdId>", "payload": { } }
```
- Message key = `aggregateId` (keeps per-booking ordering within a partition).
- Consumers MUST be idempotent: record `(consumer, eventId)` in `processed_events` in the same transaction as the side effect.
- After N failed retries, publish to `<topic>.dlq`.

| Topic | Published by | Consumed by |
|---|---|---|
| `booking-created` | booking (via outbox) | saga, projector |
| `payment-succeeded` | payment (via outbox) | saga, notification |
| `payment-failed` | payment (via outbox) | saga, notification |
| `inventory-released` | inventory (via outbox) | projector, notification |
| `booking-confirmed` | saga (via outbox) | projector, notification |
