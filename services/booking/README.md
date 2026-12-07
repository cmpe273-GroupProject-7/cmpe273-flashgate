# booking

- **Owner:** Juilee
- **Port:** 3004
- **Responsibility:** Booking command service: idempotency keys, call inventory for holds, write outbox rows, expose reserve/pay/get endpoints

## How it works
Only the gateway calls booking (`contracts/openapi/booking.yaml`); the gateway has already checked the admission
token, so booking trusts the body's `userId` / `eventId`.

**Reserve** (`POST /bookings/reserve`, `Idempotency-Key` required):

1. `idem:reserve:<userId>:<key>` in Redis has the response -> replay it (`409 idempotency_key_conflict` if the same
   key now asks for a different event or quantity).
2. `holdId = uuid(userId, Idempotency-Key)` (SHA-256, deterministic) and `POST /inventory/holds` with it.
   Inventory replays an existing `holdId`, so a retry never takes more seats.
3. One transaction: read `events.price_cents`, insert the `booking-created` outbox row with
   `event_id = uuid(holdId)` and `ON CONFLICT DO NOTHING`. Payload per `contracts/events/booking-created.json`,
   `amountCents = price_cents x seats`.
4. Cache the response in Redis (`IDEMPOTENCY_TTL_SECONDS`) and return `201 { holdId, ticketIds, expiresAt }`.

Inventory commits the hold in its own transaction, so steps 2 and 3 cannot be one DB transaction. Deriving both ids
from the request makes that safe: if booking dies between them, the client's retry (the gateway lets a same-key
retry through) gets the same hold back and writes the missing event; a hold nobody retries expires and its seats go
back (J4). Redis is only a cache: with it flushed, the derived `holdId` still lands on the same hold.
Edge case for consumers: after such a crash with no retry, `inventory-released` can arrive for a hold whose
`booking-created` was never sent.

**Pay** (`POST /bookings/{holdId}/pay`, `Idempotency-Key` and `paymentMethod` required): one transaction locks the
hold (`FOR UPDATE`), checks it is `HELD` and not past `expires_at`, moves it to `PAYMENT_PENDING` and inserts
`payment-requested` with `event_id = uuid(holdId, Idempotency-Key)`. A repeat with the same key finds its own event
and returns `202` again (even after the saga confirmed the hold); any other key gets `409 hold_not_payable`.
`payload.idempotencyKey` is the client's key as sent, which payment uses to dedupe charges, so clients should use
unique keys (UUIDs).

**Extend** (`POST /bookings/{holdId}/extend`, #141): the one-time "Extend +60s". Needs `X-User-Id` (the gateway
sends it only with a session) and calls `POST /inventory/holds/{holdId}/extend` with that user, which extends only
the owner's `HELD`, unexpired hold, once. Returns `200 { holdId, status, expiresAt }`; asking again returns the same
`expiresAt`, so no `Idempotency-Key` is needed. A reserve replayed from the Redis cache still shows the original
`expiresAt`; status has the current one.

**Status** (`GET /bookings/{holdId}`) returns `{ holdId, status, expiresAt }` from `holds`, so a second tab can
pick up an extended deadline.

| Endpoint | Success | Errors |
|---|---|---|
| `POST /bookings/reserve` | `201` (also for a replay) | `400 bad_request`, `404 event_not_found`, `409 sold_out` / `idempotency_key_conflict` / `hold_not_active`, `503 inventory_unavailable` |
| `POST /bookings/{holdId}/pay` | `202` (also for a same-key retry) | `400 bad_request`, `404 hold_not_found`, `409 hold_not_payable` / `hold_expired` |
| `POST /bookings/{holdId}/extend` | `200` (also when already extended) | `401 sign_in_required`, `404 hold_not_found`, `409 hold_not_extendable` / `hold_expired`, `503 inventory_unavailable` |
| `GET /bookings/{holdId}` | `200` | `404 hold_not_found` |

## Metrics
`db_query_duration_seconds`, `db_query_errors_total`, `db_inflight_queries` (`contracts/metrics.md`) with
`operation` = `reserve_txn`, `pay_txn`, `get_booking`; sold out, conflicts and other business outcomes are not DB
errors. `booking_requests_total{action,outcome}` counts reserve/pay/extend results (`created`, `replayed`, `sold_out`, ...).

Env: `PORT` (3004), `DATABASE_URL`, `REDIS_URL`, `INVENTORY_URL` (`http://localhost:3005`; compose sets
`http://inventory:3005`), `HOLD_TTL_SECONDS` (300), `INVENTORY_TIMEOUT_MS` (3000), `IDEMPOTENCY_TTL_SECONDS` (86400).

## Run / test
```bash
npm run infra:up
npm run dev -w @flashgate/inventory
npm run dev -w @flashgate/booking
npm test -w @flashgate/booking   # needs Postgres + Redis (skips if unreachable); runs a real inventory in-process
```
Tests cover: contract payloads for both events, same-key retry (cached and with Redis flushed), a crash between the
hold and the outbox row, 20 concurrent same-key reserves -> one hold and one event, key reuse, sold out, inventory
down, pay retries, 10 concurrent pays -> one event, expired/released holds, metrics, and one run end to end through
the real gateway. Random hold ids or dropping `ON CONFLICT DO NOTHING` make the retry and race tests fail.

## Status
- [x] Skeleton running
- [x] Core logic: reserve with `Idempotency-Key` + `booking-created`, pay + `payment-requested`, status (J3)
- [x] Tests
- [x] DB metrics exported (booking half of J5)
- [x] Metrics & dashboard panel: DB p95, errors/s and in-flight on the FlashGate overview dashboard (T5)
