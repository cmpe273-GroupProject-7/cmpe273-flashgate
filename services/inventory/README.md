# inventory

- **Owner:** Juilee
- **Port:** 3005
- **Responsibility:** Inventory service: atomic hold/confirm/release with TTL against PostgreSQL unique constraints; hold expiry worker

## How it works
One row per seat in `tickets` (`AVAILABLE -> HELD -> SOLD`, or back to `AVAILABLE` on release) and one row per
hold in `holds` (`contracts/db/schema.sql`). A hold is a single transaction:

1. `INSERT INTO holds ... ON CONFLICT DO NOTHING`: if the `holdId` (or `idempotencyKey`) already exists, the
   existing hold is returned instead of taking more seats, so booking can safely retry a timed-out call.
2. `SELECT id FROM tickets WHERE event_id = $1 AND status = 'AVAILABLE' ORDER BY id LIMIT $qty FOR UPDATE SKIP LOCKED`.
   Concurrent holds lock *different* rows instead of queueing behind the same seats.
3. Fewer rows than `quantity` -> throw -> `ROLLBACK` (the hold row goes too) -> `409 sold_out`. Holds are all-or-nothing.
4. Otherwise mark those tickets `HELD` with `hold_id` and `COMMIT`.

A seat is only ever handed out by a transaction holding its row lock, and only while it is `AVAILABLE`, so two
holds can never get the same seat. `confirm` and `release` lock the `holds` row first (`FOR UPDATE`), so calls on one
hold run one at a time; a confirm racing a release ends with exactly one winner, never half-sold tickets.

Trade-off of `SKIP LOCKED`: when the last few seats are locked by a request that is about to roll back (say it asked
for 4 and only 3 were left), a concurrent request can get `sold_out` for seats that free up a moment later. It can
under-sell for an instant, never over-sell; clients retry.

`expiresAt` is `now() + ttlSeconds` (DB clock). Confirm refuses a `HELD` hold past `expiresAt` (`409 hold_expired`)
but accepts `PAYMENT_PENDING` at any time: once payment has started the saga owns the outcome (`contracts/events/README.md`).

## Expiry worker and `inventory-released` (J4)
Every release writes one `inventory-released` outbox row in the same transaction that frees the seats: the saga's
`PAYMENT_FAILED` / `PAYMENT_TIMEOUT`, a `CANCELLED`, or the worker's `EXPIRED`. The payload is the inner payload only
(`{ holdId, eventId, ticketIds, reason, userId }`; the outbox publisher builds the envelope). A repeated release finds
the hold already `RELEASED`/`EXPIRED` and writes nothing, so there is exactly one event per hold.

The worker runs inside every inventory instance. Every `EXPIRY_INTERVAL_MS` it takes up to `EXPIRY_BATCH_SIZE`
`HELD` holds past `expires_at` (oldest first, `FOR UPDATE SKIP LOCKED`), marks them `EXPIRED`, returns their seats and
writes the events, and keeps going while batches come back full. `SKIP LOCKED` lets several replicas share the work
and skips a hold that a confirm, release or `/pay` is busy with; if it is still `HELD` afterwards, the next run gets
it. `PAYMENT_PENDING` holds are never expired here: the saga releases them on `payment-failed` or its own timeout.
Admission's lease (`POST /admission/release`) is not released yet; that needs the queue token, which inventory does
not store, so it waits for integration (leases also expire on their own after `ADMIT_LEASE_SECONDS`).

## API (internal: booking and saga call it; not routed through the gateway)
The full contract is `contracts/openapi/inventory.yaml`; `infra/test/inventory-contract.test.js` fails if a route,
error code or limit here changes without it.

| Method | Path | Body | Success | Errors |
|---|---|---|---|---|
| POST | `/inventory/holds` | `{ eventId, userId, quantity (1-4), holdId (uuid), ttlSeconds?, idempotencyKey? }` | `201` new hold, `200` same `holdId` replayed | `400 bad_request`, `404 event_not_found`, `409 sold_out`, `409 idempotency_key_conflict` |
| GET | `/inventory/holds/{holdId}` | | `200` | `400 bad_request`, `404 hold_not_found` |
| POST | `/inventory/holds/{holdId}/confirm` | `{ paymentId? }` | `200` (idempotent) | `400 bad_request`, `404 hold_not_found`, `409 hold_not_active` (released/expired), `409 hold_expired` |
| POST | `/inventory/holds/{holdId}/release` | `{ reason?: PAYMENT_FAILED \| PAYMENT_TIMEOUT \| EXPIRED \| CANCELLED }` | `200` (idempotent) | `400 bad_request`, `404 hold_not_found`, `409 hold_confirmed` |

Hold / get / confirm return `{ holdId, eventId, userId, status, ticketIds, expiresAt }`. Confirm also writes the
hold's single `bookings` row (`CONFIRMED`, `payment_id`) in the same transaction and adds `bookingId` and `paymentId`
to its response; a repeat confirm can fill in a missing `paymentId` but never replaces one. Release returns
`{ holdId, eventId, status, reason, ticketIds }`, where `ticketIds` are the seats this call put back (the
`inventory-released` payload); releasing again returns `ticketIds: []`. `ttlSeconds` defaults to `HOLD_TTL_SECONDS`;
`idempotencyKey` (stored in `holds.idempotency_key`) defaults to `holdId`. Booking relies on that default: it derives
`holdId` from the user and the client's `Idempotency-Key`, so a retried reserve always asks for the same hold.

```bash
H=$(node -e "console.log(crypto.randomUUID())")
curl -s -XPOST localhost:3005/inventory/holds -H 'Content-Type: application/json' \
  -d "{\"eventId\":\"evt-demo-1\",\"userId\":\"u1\",\"quantity\":2,\"holdId\":\"$H\"}"
curl -s -XPOST localhost:3005/inventory/holds/$H/confirm
```

## Metrics
`db_query_duration_seconds`, `db_query_errors_total`, `db_inflight_queries` (`contracts/metrics.md`, via
`createDbMetrics`) with `operation` = `hold`, `get_hold`, `confirm`, `release`, `expire_batch`. Business outcomes (`sold_out`,
`hold_not_found`, ...) are **not** DB errors, so a sell-out does not look like DB distress to admission's backpressure.
`inventory_hold_requests_total{outcome}` counts `held`, `replayed`, `sold_out`, `bad_request`, ...;
`inventory_holds_expired_total` counts holds the worker expired.

Env: `PORT` (3005), `DATABASE_URL`, `PG_POOL_MAX` (10), `PG_CONNECT_TIMEOUT_MS` (5000), `HOLD_TTL_SECONDS` (300),
`EXPIRY_INTERVAL_MS` (1000), `EXPIRY_BATCH_SIZE` (100).

## Run / test
```bash
npm run infra:up                           # Postgres loads contracts/db/schema.sql on first start
npm run dev -w @flashgate/inventory
npm test -w @flashgate/inventory           # needs Postgres; tests load the schema and skip if it is unreachable
```
`test/concurrency.test.js` is the M1 check: 1000 parallel holds through 4 app instances (separate pools, one DB) on
500 seats -> exactly 500 succeed, 500 `sold_out`, no seat twice. It also covers mixed quantities (no partial holds)
and confirm racing release on the same hold. Removing `FOR UPDATE SKIP LOCKED` makes all three fail (1000 "successes").

`test/expiry.test.js` (J4): one `inventory-released` row per release with the saga's reason; only expired `HELD`
holds are touched; 4 replicas expiring 200 abandoned holds at once -> each expires once, one event each, all seats
back; the worker racing a saga release -> one winner and one event per hold; the running worker plus its metrics.
Without the worker's row lock the 200 holds "expire" 580 times. The worker is global, so this package runs its test
files one at a time (`--test-concurrency=1`).

## Open items
- Release admission's lease (`POST /admission/release`) when a hold ends; needs the queue token (integration, with Thanzeel).

## Status
- [x] Skeleton running
- [x] Core logic: hold / confirm / release with `FOR UPDATE SKIP LOCKED` (J1)
- [x] Tests: 1000 holds on 500 seats -> exactly 500, all-or-nothing, replay, confirm/release race, bookings row, metrics
- [x] Hold expiry worker + `inventory-released` outbox row on every release (J4)
- [x] Metrics & dashboard panel: DB p95, errors/s and in-flight on the FlashGate overview dashboard (T5)
- [x] Internal API contract (`contracts/openapi/inventory.yaml`), kept in sync with the code by an infra test
