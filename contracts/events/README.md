# Kafka events (v1, frozen)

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
| `payment-requested` | booking (via outbox), on `POST /bookings/{holdId}/pay` | saga |
| `payment-succeeded` | payment (via outbox) | saga, notification |
| `payment-failed` | payment (via outbox) | saga, notification |
| `inventory-released` | inventory (via outbox) | projector, notification |
| `booking-confirmed` | saga (via outbox) | projector, notification |

## Booking flow (who emits what)

1. `POST /bookings/reserve` -> booking writes the hold + `booking-created` in one transaction.
2. `POST /bookings/{holdId}/pay` -> booking moves the hold `HELD -> PAYMENT_PENDING` and writes `payment-requested` in one transaction.
3. saga consumes `payment-requested` and calls payment with `payload.idempotencyKey` (the client's `Idempotency-Key` on `/pay`), so a redelivered event never charges twice.
4. payment writes `payment-succeeded` or `payment-failed`.
5. saga confirms the hold and emits `booking-confirmed`, or releases it (inventory emits `inventory-released`, reason `PAYMENT_FAILED`).

A hold still `HELD` past `expires_at` is released by the expiry worker (`inventory-released`, reason `EXPIRED`). A `PAYMENT_PENDING` hold is never expired by the worker; the saga owns it and releases it on `payment-failed` or its own payment timeout, so a payment in flight cannot race the expiry.
