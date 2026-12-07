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

**Status** (`GET /bookings/{holdId}`) returns `{ holdId, status }` from `holds`.

| Endpoint | Success | Errors |
|---|---|---|
| `POST /bookings/reserve` | `201` (also for a replay) | `400 bad_request`, `404 event_not_found`, `409 sold_out` / `idempotency_key_conflict` / `hold_not_active`, `503 inventory_unavailable` |
| `POST /bookings/{holdId}/pay` | `202` (also for a same-key retry) | `400 bad_request`, `404 hold_not_found`, `409 hold_not_payable` / `hold_expired` |
| `GET /bookings/{holdId}` | `200` | `404 hold_not_found` |

## Tickets, the door check and transfers (#145)
`GET /bookings/{holdId}/tickets` (the gateway requires a session and sends `X-User-Id`) returns, for the buyer of a
`CONFIRMED` booking, each ticket they still hold with a rotating code and `transfersLeft` / `checkedInAt`, the tickets
they gave away under `transferred`, plus `validUntil` (when to ask again) and `periodSeconds` (15). `GET /tickets`
(gateway: `GET /bookings/tickets`) lists every ticket the user holds, bought or received (`received: true`), with
event name, venue and start time.

The code is `FG1.<ticketId>.<window>.<mac>`: `window` is the Unix time divided by 15 and `mac` is the first 96 bits
(16 base64url characters) of `HMAC-SHA256(TICKET_CODE_SECRET, "flashgate-ticket:v1:<ticketId>:<holdId>:<transfers>:<window>")`
(`packages/common/src/tickets.js`). So the QR code changes every 15 s and a screenshot stops working, and a transfer
(which bumps `tickets.transfers`) ends every code the previous owner had. Only booking holds the secret.

`POST /bookings/check-in` `{ code }` is for the door scanner, which sends `X-Door-Key` (`DOOR_SCANNER_KEY`; unset ->
`503 check_in_disabled`, wrong -> `401 invalid_door_key`). It answers `200 { valid: true, ticketId, eventId,
seatLabel, holdId, checkedInAt }`, or `200 { valid: false, reason }` with `malformed`, `invalid` (forged or edited),
`expired` (outside the windows either side of now), `transferred` (from before the ticket changed hands), `not_sold`
(no longer part of a confirmed booking) or `already_used` (with the first scan's `checkedInAt`). **Single entry:** the
first valid scan sets `tickets.checked_in_at` in one `UPDATE ... WHERE checked_in_at IS NULL AND transfers = <seen>`,
so a code shared within its 30 seconds, scanned at several doors at once, still lets exactly one person in.

`POST /tickets/{ticketId}/transfer` `{ toUserId, priceCents? }` (gateway: `POST /bookings/tickets/{ticketId}/transfer`
with `toEmail`) passes the signed-in owner on to inventory as `fromUserId`; inventory checks and records it (see its
README). `transfersLeft` uses `TICKET_TRANSFER_LIMIT` (default 2, the same as inventory, which enforces it).
The new columns (`tickets.owner_id`, `transfers`, `checked_in_at`) and the `ticket_transfers` table come from
`schema.sql` on a new volume, and from `ensureTicketColumns` at booking start-up (or a ticket query's first use) on
an existing one. DB `operation` labels: `get_tickets`, `my_tickets`, `check_in`, `check_in_mark`;
`booking_requests_total{action}` counts each outcome of `tickets`, `my_tickets`, `check_in` and `transfer`.

| Endpoint | Success | Errors |
|---|---|---|
| `GET /bookings/{holdId}/tickets` | `200` | `401 sign_in_required`, `404 hold_not_found`, `409 booking_not_confirmed` |
| `GET /tickets` | `200` | `401 sign_in_required` |
| `POST /bookings/check-in` | `200` (`valid` true or false) | `400 bad_request`, `401 invalid_door_key`, `503 check_in_disabled` |
| `POST /tickets/{ticketId}/transfer` | `200` | `401 sign_in_required`, `503 inventory_unavailable`, and inventory's `400` / `404` / `409` / `422` as is |

## Metrics
`db_query_duration_seconds`, `db_query_errors_total`, `db_inflight_queries` (`contracts/metrics.md`) with
`operation` = `reserve_txn`, `pay_txn`, `get_booking`; sold out, conflicts and other business outcomes are not DB
errors. `booking_requests_total{action,outcome}` counts reserve/pay results (`created`, `replayed`, `sold_out`, ...).

Env: `PORT` (3004), `DATABASE_URL`, `REDIS_URL`, `INVENTORY_URL` (`http://localhost:3005`; compose sets
`http://inventory:3005`), `HOLD_TTL_SECONDS` (300), `INVENTORY_TIMEOUT_MS` (3000), `IDEMPOTENCY_TTL_SECONDS` (86400),
`TICKET_CODE_SECRET` (dev default; the AWS deploy generates one per host), `DOOR_SCANNER_KEY` (unset: door check off),
`TICKET_TRANSFER_LIMIT` (2).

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
