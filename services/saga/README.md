# saga

- **Owner:** Sukruti
- **Port:** 3006
- **Responsibility:** Saga orchestrator for the booking/payment lifecycle: on `payment-requested` charge through payment; on success confirm the hold and emit `booking-confirmed`; on failure or timeout release the hold.

Run locally: `npm run dev -w @flashgate/saga` (needs `npm install` at repo root, and the compose Postgres + Kafka; payment and inventory for real bookings).
Tests: `npm test -w @flashgate/saga` (Postgres only; payment and inventory are faked so tests can make them fail).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## How it works

Two halves, both driven by the `saga_state` table, so nothing important lives only in memory:

1. **Kafka handlers** (through the shared idempotent consumer, S2): `booking-created`, `payment-requested`, `payment-succeeded`, `payment-failed`, `inventory-released`. They only **record** what happened and when to act next (`next_attempt_at`), in the same transaction as `processed_events`.
2. **A worker loop** picks rows whose `next_attempt_at` has come and does **one HTTP step** each:

| Row state | Step |
|---|---|
| `PAYMENT_PENDING`, no deadline yet | **charge**: `POST /payments` with `idempotencyKey = holdId:clientKey`. When payment accepts, save its deadline and sleep until it |
| deadline passed, no result | **cancel** (cancel-first): `CANCELLED`/`FAILED` → release, `SUCCEEDED` → confirm, **404 → the charge never arrived, send it (never release)** |
| outcome `CONFIRM` | `POST /inventory/holds/{id}/confirm {paymentId}`, then `CONFIRMED` + `booking-confirmed` in the outbox in one transaction |
| outcome `RELEASE` | `POST /inventory/holds/{id}/release {reason}` (inventory writes `inventory-released`), then `RELEASED` |

The worker claims rows with a **lease** (`FOR UPDATE SKIP LOCKED`, `next_attempt_at = now + lease`): several saga copies share the work, and if a copy dies mid-step the row becomes due again when its lease ends.

**Admission slot (#117).** `booking-created` carries the user's waiting-room `queueToken` (from the admission token's `qt` claim, passed on by the gateway and booking). Once the booking is `CONFIRMED` or `RELEASED` (paid, failed, timed out, expired or cancelled), the same loop calls admission's `POST /admission/release {eventId, queueToken}`, so the next person in line is admitted now instead of when the slot times out. It works like the other steps: claimed with a lease (`admission_next_at`), retried with backoff while admission is down (`admission_attempts`), done once (`admission_released`). A booking older than `SAGA_ADMISSION_RELEASE_MAX_AGE_MS` is not retried any more: its slot has timed out by itself. Events without a token (older bookings) are skipped. The saga adds these columns at startup when the database lacks them, because deploys do not re-run `schema.sql`.

### Rules
- **Seats are released only for payment reasons:** card failed (`PAYMENT_FAILED`) or payment didn't finish by its deadline (`PAYMENT_TIMEOUT`). A short outage of the saga, payment or inventory never costs the user their seats: steps are retried with backoff (and visible in metrics).
- **No charge long after checkout:** if a charge could not be handed to payment within `SAGA_MAX_CHARGE_AGE_MS` (15 min) of the booking starting, the saga stops charging. Cancel-first, like the deadline: payment says it never got it (404) or cancelled → released as `PAYMENT_TIMEOUT` (the user gets the timeout message); it had succeeded → confirmed. While payment cannot be reached the seats stay held and no new charge is sent.
- **No stampede on payment:** at most `SAGA_CHARGE_RATE_PER_SEC` (20) charges per second per saga copy; the rest wait for the next pass without counting as a failed attempt. Each pass finishes decided bookings (confirm, release) first, then deadlines, then new charges, so paid users get their tickets before a backlog of charges.
- **The payment deadline starts when payment accepts the charge**, not when the user clicked Pay.
- **No in-memory timers:** the deadline is a column; any saga copy enforces it.
- **Every step is idempotent** (payment idempotency key, inventory confirm/release), so redoing a step after a crash is safe.
- `payment-requested` only starts a payment from `HELD`; a late or repeated event changes nothing.
- The client's `Idempotency-Key` is scoped to the hold (`holdId:key`) because payment keys are unique across all holds.

## Failure and restart behaviour

| What fails | What happens | Checked by |
|---|---|---|
| Payment service down when the user pays | Charge retried with backoff; hold stays `PAYMENT_PENDING`; confirmed once payment is back | test + live drill (payment killed for 8s) |
| Admission down when a booking finishes | Slot release retried with backoff; the slot is freed once admission answers, or times out by itself (`ADMIT_LEASE_SECONDS`) | test |
| Saga dies while freeing a slot | The lease ends and another pass (any copy) frees it; a second release is harmless (`released: false`) | test |
| Payment down for longer than 15 min | Stops charging; cancel-first; released as `PAYMENT_TIMEOUT` once payment answers (or confirmed if a lost charge had succeeded); never charged late | test |
| Payment back after an outage with a backlog | Charges go out at most 20/s per copy; confirms and releases first | test |
| Inventory down when confirming / releasing | Retried until it answers; one `booking-confirmed` | test |
| Saga killed (all copies) | Events wait in Kafka, state in Postgres; after restart it continues | live drill (`kill -9` both copies) |
| Saga copy dies mid-step | Lease ends, another copy redoes the step (idempotent) | test |
| Two copies running | Each booking handled by one copy at a time (`SKIP LOCKED`) | test (3 workers, 12 bookings) |
| Two copies reading Kafka | Topics have 3 partitions (`KAFKA_TOPIC_PARTITIONS`), so both copies read events, not just one; a copy that dies hands its partitions to the other | D2 drill: replay split 276 / 341 between the copies |
| Charge reached payment but the answer was lost | Retry with the same key returns the same payment: charged once | test |
| Payment finished but its event was lost | The retry/replay shows the final status; the saga decides from it | test |
| Woken before the deadline | Never cancels early; sleeps until the deadline | test |
| Duplicate / late events | Ignored once decided or finished; one `booking-confirmed` | test |
| Hold expires or is cancelled before the user pays | `inventory-released` (`EXPIRED` / `CANCELLED`) moves `HELD` → `RELEASED` with that reason, so saga and inventory agree; a late Pay is ignored | test + Docker (abandoned hold) |
| That release arrives before `booking-created` (topics are not ordered) | The row is created as `RELEASED`; the late `booking-created` can't make it `HELD` again | test |
| A release of a hold whose payment the saga is handling | Not acted on (logged); the saga's own worker still decides with inventory. The echo of the saga's own release is ignored | test |
| Payment failed, but the seats were confirmed outside the saga (direct call to inventory, hand edit, bug) | Logged `CONFIRMED WITHOUT OUR PAYMENT`, `saga_state` mirrors inventory (`CONFIRMED`, our `RELEASE` decision kept), `saga_outcomes_total{result="anomaly"}`; **no** `booking-confirmed`, because the user has not paid and the event needs a `paymentId`. Needs a human. Not expected: only the saga confirms, and only after a successful payment | test |
| Paid but inventory refuses confirm (seats gone) | **Not** silently confirmed: logged `PAID BUT NOT CONFIRMED`, `saga_outcomes_total{result="anomaly"}`; needs a refund by a human. Not expected (payment-pending holds are never expired) | test |
| SIGTERM | Finishes the message and the worker pass in flight, closes Kafka and Postgres | `startWithCleanup` |

Live drill (real inventory, booking, payment, outbox-publisher, two saga copies, local Postgres/Kafka): `tok_visa` → CONFIRMED, `tok_chargeDeclined` → RELEASED (`PAYMENT_FAILED`), `tok_slow` → RELEASED (`PAYMENT_TIMEOUT`, 4s deadline), payment down 8s → CONFIRMED after restart, both sagas `kill -9` → CONFIRMED after restart; one payment per hold, one event each, 0 errors.

## Config

| Env | Default | Meaning |
|---|---|---|
| `PAYMENT_URL` | `http://payment:3007` | Payment service |
| `INVENTORY_URL` | `http://inventory:3005` | Inventory service |
| `ADMISSION_URL` | `http://admission:3002` | Admission service (slot release) |
| `SAGA_PAYMENT_TIMEOUT_MS` | `60000` | Payment deadline, counted from when payment accepts the charge |
| `SAGA_MAX_CHARGE_AGE_MS` | `900000` | Stop trying to hand a charge to payment this long after the booking started (then cancel-first and release) |
| `SAGA_CHARGE_RATE_PER_SEC` | `20` | Charges per second per saga copy (token bucket); set to the payment provider's limit divided by the number of copies |
| `SAGA_LEASE_MS` | `30000` | How long a claimed step is reserved for one saga copy |
| `SAGA_RETRY_BASE_MS` / `SAGA_RETRY_CAP_MS` | `500` / `30000` | Backoff for failed steps (exponential, jittered, no limit on attempts) |
| `SAGA_HTTP_TIMEOUT_MS` | `5000` | Timeout for each call to payment / inventory / admission |
| `SAGA_ADMISSION_RELEASE_MAX_AGE_MS` | `900000` | Stop trying to free a booking's admission slot when the booking is this old (the slot, at most 10 min, has timed out by itself) |
| `SAGA_POLL_MS` | `200` | Worker poll interval |
| `KAFKA_BROKERS`, `DATABASE_URL`, `CONSUMER_MAX_RETRIES` | | see `@flashgate/common` |

## Metrics

| Metric | Type | Meaning |
|---|---|---|
| `saga_outcomes_total{result}` | counter | `confirmed`, `released_payment_failed`, `released_payment_timeout`, `released_expired`, `released_cancelled` (never paid), `anomaly` |
| `saga_step_errors_total{step}` | counter | failed steps that will be retried (`charge`, `cancel`, `confirm`, `release`, `admission_release`) |
| `saga_admission_releases_total{result}` | counter | admission slots of finished bookings: `released`, `already_free` (had timed out), `gave_up` (too old), `rejected` (admission said 400) |
| `saga_in_progress` | gauge | bookings whose payment is still being handled (from the table) |
| `saga_charges_unsent` | gauge | charges payment hasn't accepted yet: grows while payment is down (alert) |
| `saga_oldest_in_progress_seconds` | gauge | age of the oldest booking in progress: alert if it keeps growing |
| `oversold_seats{event}` | gauge | oversold seats per event from the sale dashboard's view `grafana.oversell` (read at most every 30 s); must be 0, `OversellDetected` pages above 0 (#118) |
| `oversell_check_ok` | gauge | 1 if that view could be read; 0 means `oversold_seats` is unknown (view not created yet by `grafana-db-init`, or Postgres failing) |
| consumer metrics | | `dlq_messages_total`, `consumer_*` from the shared consumer (S2) |

## Known limitations
- A message that fails in the handler itself (e.g. a malformed payload) still goes to the DLQ after the consumer's 5 retries (S2 behaviour); payment/inventory outages don't, because handlers never call them.
- "Paid but not confirmed" needs a manual refund (no refund flow).

## Status
- [x] Skeleton running
- [x] Core logic
- [x] Tests
- [ ] Dashboard panel (metrics above)
