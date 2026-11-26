# payment

- **Owner:** Sukruti
- **Port:** 3007
- **Responsibility:** Mock payment processor. Idempotent charges, test cards, configurable failures and latency; results go to the outbox as `payment-succeeded` / `payment-failed`.

Run locally: `npm run dev -w @flashgate/payment` (needs `npm install` at repo root and the compose Postgres).
Tests: `npm test -w @flashgate/payment` (Postgres only; skip themselves if it isn't reachable).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## How it works

Internal service: only the saga calls it (not exposed through the gateway).

1. `POST /payments` stores a `PROCESSING` row and returns at once (202). Nothing else happens in the request.
2. A worker loop finishes payments whose processing time is over: it sets `SUCCEEDED` / `FAILED` **and** writes the outbox row in one transaction. The outbox publisher sends it to Kafka; the saga and notification react.
3. At its payment deadline the saga calls `POST /payments/{holdId}/cancel` (cancel-first, see `contracts/events/README.md`). It cancels only a payment that is still `PROCESSING`; otherwise it returns the final status, so the saga **releases** on `CANCELLED`/`FAILED` and **confirms** on `SUCCEEDED`.

Payment never completes a charge after its deadline.

### Processor retries

A real processor sometimes fails for a moment (`processor_error`) although the card is fine. Only that error is retried; a decline or a bad card is final at once (retrying can't change the answer).

- After a `processor_error` the payment **stays `PROCESSING`** and the next try is due at `retry_at` = now + backoff + processing time. No event is written, so the saga just keeps waiting.
- Backoff is exponential with **equal jitter** (`backoffMs` from `@flashgate/common`): about 0.5–1 s, then 1–2 s, ... capped. Jitter spreads out the retries when many payments hit the same hiccup at once.
- It **gives up** (`FAILED`, `processor_error`, one `payment-failed`) after `PAYMENT_MAX_ATTEMPTS` tries, or earlier when the next answer would land within `PAYMENT_RETRY_MARGIN_MS` of the deadline, so a retry never races the saga's cancel.
- `attempts` and `retry_at` are columns, so a crash or restart mid-wait still retries on time.
- After a long outage, overdue retries are drained in batches (`LIMIT`), oldest first, not all at once.
- Not done (future work): a circuit breaker that stops calling a processor that keeps failing and lets traffic back in slowly.

## API

| Call | Body | Responses |
|---|---|---|
| `POST /payments` | `{ holdId, userId, amountCents, paymentMethod, idempotencyKey, deadline }` (all required) | **202** new payment (`PROCESSING`) · **200** same `idempotencyKey` again (same payment, current status) · **400** `bad_request` · **409** `idempotency_key_reused` (same key, different details) or `payment_exists_for_hold` (hold already has a payment under another key) · **422** `deadline_passed` (nothing stored or charged) |
| `GET /payments/{holdId}` | | **200** payment · **404** `payment_not_found` |
| `POST /payments/{holdId}/cancel` | | **200** payment (`CANCELLED` if this call cancelled it, otherwise its final status) · **404** `payment_not_found` |

Payment body: `{ paymentId, holdId, userId, amountCents, status, failureReason, deadline }`, status one of `PROCESSING`, `SUCCEEDED`, `FAILED`, `CANCELLED`. Errors: `{ error, message }`.

The saga passes `idempotencyKey` = `payment-requested.payload.idempotencyKey` and its own `deadline`, so a redelivered event never charges twice and both services agree on the deadline.

## Test cards (`paymentMethod`)

| Card | Result | Use |
|---|---|---|
| `tok_visa` | succeeds | normal path |
| `tok_chargeDeclined` | fails, reason `card_declined` | declined path (seats released, user told) |
| `tok_slow` | never finishes before the deadline; the saga's cancel wins | timeout path (release reason `PAYMENT_TIMEOUT`) |
| `tok_lateSuccess` | succeeds just before the deadline | "timer fired but payment already succeeded" path (saga confirms) |
| anything else | fails, reason `invalid_payment_method` | no default success |

`payment-failed` reasons: `card_declined`, `invalid_payment_method`, `processor_error` (from `PAYMENT_FAILURE_RATE`, only after the retries above), `deadline_exceeded` (see below).

## Config

| Env | Default | Meaning |
|---|---|---|
| `PAYMENT_LATENCY_MS` | `0` | Processing time for every payment (except `tok_slow` / `tok_lateSuccess`) |
| `PAYMENT_FAILURE_RATE` | `0` | Chance (0–1) that one `tok_visa` **try** gets `processor_error`, for load tests (decided per try, so a retry can succeed) |
| `PAYMENT_MAX_ATTEMPTS` | `3` | Processor tries per payment (first try + retries), at least 1 |
| `PAYMENT_RETRY_BASE_MS` | `1000` | Backoff base: retry n waits half to all of base × 2^(n-1) |
| `PAYMENT_RETRY_CAP_MS` | `8000` | Longest backoff |
| `PAYMENT_RETRY_MARGIN_MS` | `1000` | No retry whose answer would land closer than this to the deadline |
| `PAYMENT_TIMEOUT_GRACE_MS` | `30000` | After the deadline, how long to leave a `PROCESSING` payment for the saga's cancel before failing it with `deadline_exceeded` |
| `PAYMENT_LATE_SUCCESS_MARGIN_MS` | `2000` | How long before the deadline `tok_lateSuccess` succeeds |
| `PAYMENT_POLL_MS` | `100` | Worker poll interval |
| `DATABASE_URL`, `PG_POOL_MAX` | | Postgres (see `@flashgate/common`) |

A bad value (e.g. `PAYMENT_FAILURE_RATE=2`) stops the service at startup with a clear message.

## Failure and restart behaviour

Everything is in the `payments` table; nothing is kept in memory.

| What fails | What happens |
|---|---|
| Same request twice (retry, redelivered event) | Same payment returned, charged once (unique `idempotency_key`, one payment per hold) |
| Service crashes / is killed with payments in progress | They stay `PROCESSING`; after restart the worker finishes them. Processing time is worked out from `created_at`, so it survives restarts |
| Crash in the middle of finishing a batch | Status change and outbox row are one transaction: both roll back, the next run finishes each payment once |
| Postgres restarts | That batch rolls back and is retried; requests during the restart fail and succeed when retried; the process keeps running |
| Worker and saga cancel act on the same payment at the same moment | Row lock: exactly one wins. Cancel wins → `CANCELLED`, no event. Worker wins → final status + one event, and the cancel returns it |
| Saga is down at the deadline | After `PAYMENT_TIMEOUT_GRACE_MS` the worker fails the payment with `deadline_exceeded` (one `payment-failed`), so nothing stays `PROCESSING` forever and nothing is charged late |
| Charge request arrives after the deadline | 422 `deadline_passed`, nothing stored. Create and cancel take a per-hold lock, so a cancel can never miss a payment being created |
| Processor error (`processor_error`) | Retried with backoff + jitter inside the deadline; gives up after `PAYMENT_MAX_ATTEMPTS` or when time runs out. Live run, 40 payments at 50% error rate: 35 succeeded (9 after a retry), 5 failed, one event each |
| Crash while waiting for a retry | `retry_at` is in the table: after restart the worker retries on time, never early |
| Saga cancels while a retry is waiting | Cancel wins (`CANCELLED`), the retry never runs, no event |
| Two payment replicas | `FOR UPDATE SKIP LOCKED`: each payment is finished by exactly one |
| SIGTERM | Finishes the batch in flight, then closes Postgres (`startWithCleanup`) |

A cancel writes no event: the saga releases the hold, and inventory's `inventory-released` (reason `PAYMENT_TIMEOUT`) tells the user. This avoids two different messages for one timeout.

## Metrics

| Metric | Type | Meaning |
|---|---|---|
| `payment_requests_total{result}` | counter | `created`, `replayed` (same key), `rejected` |
| `payments_completed_total{status,reason}` | counter | payments finished by the worker |
| `payment_retries_total` | counter | processor errors retried (payment still `PROCESSING`) |
| `payment_cancels_total{result}` | counter | `cancelled` (still processing) or `too_late` (already finished) |
| `payment_worker_errors_total` | counter | worker batches rolled back |
| `payment_completion_seconds` | histogram | time from created to finished |
| `payments_processing` | gauge | payments not finished yet (read from the table, so right after a restart) |

## Status
- [x] Skeleton running
- [x] Core logic
- [x] Tests
- [ ] Dashboard panel (metrics above)
