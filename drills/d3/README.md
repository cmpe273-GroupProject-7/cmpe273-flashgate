# D3 drill: duplicate payment callback or retry, the user is charged once (#28)

- **Owner:** Sukruti
- **Result:** **PASS**, twice in a row (Nov 26, full Docker stack on `main` at `c6a16b6`)
- **Script:** `drills/d3/drill.sh`, about 75 seconds, exit code 0 means pass

## What it proves

However a payment gets duplicated, by the user, by a retry, by a resent event or by a crash:

- the user is charged **once**;
- the booking is confirmed **once**;
- the user gets **one** message.

## How to run

```bash
docker compose -f infra/docker-compose.yml up -d --build   # the full stack, like the demo
./drills/d3/drill.sh
```

It goes through the public entry point (nginx on :8080): join the queue, get admitted, reserve, pay. It also calls the payment service on :3007 directly to act as a retrying saga. It needs 8 free seats on `evt-demo-1`.

## The four duplicates

Each scenario books its own hold, then runs the same 8 checks on it: saga and hold CONFIRMED, **1 payment**, 1 `payment-requested`, 1 payment result, 1 `booking-confirmed`, 1 booking row, 2 seats SOLD, and one CONFIRMED message.

| | Duplicate | What we did | What happened |
|---|---|---|---|
| **A** | User double-clicks **Pay** | 10 identical Pay requests at once (same `Idempotency-Key`) | All 10 got 202; one `payment-requested`, one charge |
| | …then pays again from a **second tab** | Pay with a new key after the first paid | **409** `hold_not_payable`; nothing new |
| **B** | Saga **retries the charge** (e.g. it crashed after sending it) | The saga's exact charge request, 10 times at once | All 10 got **200** with the existing payment; still one charge |
| | A charge with a **different key** for the same hold | | **409** `payment_exists_for_hold` |
| | Two charges **racing to be first** | 10 first-time charges for a brand-new hold at once | Exactly **one 202** (created), nine 200 (saw it); one row. Then cancelled, never charged |
| **C** | The payment result is **delivered twice** | The outbox resent `payment-succeeded` with the same `eventId` | Saga and notification each skipped it as a duplicate (`processed_events`) |
| | A **second callback** with new id, same content | Injected a second `payment-succeeded` with a new `eventId` | The saga handled it as a no-op: the booking was already CONFIRMED, so it was ignored, with no second confirm or message |
| **D** | Payment service **killed mid-charge** | `docker kill` while the charge was PROCESSING, started again 5 s later | The restarted worker finished the same payment; one result event, confirmed once |

**42/42 checks pass in both runs.**
- Evidence from run 1: the payment service answered 19 charge requests as replays, the saga logged the injected callback as `ignored`, and notification skipped it as `no_message`.
- **Negative check:** the "1 payment result" check really can fail. Counting hold C's results *with* the injected callback gives 2, so it would fail.

## Why it holds

| Layer | Guard |
|---|---|
| Booking (Pay) | Row lock on the hold plus a deterministic `payment-requested` id from `(holdId, Idempotency-Key)`. A repeat finds its own event and gets 202 again; a new key on a hold that already moved on gets 409 |
| Payment (charge) | `idempotency_key` UNIQUE and one payment per hold (`hold_id` primary key): a retry returns the existing payment, a racing duplicate loses the insert, and a different key gets 409 |
| Payment (worker crash) | The status change and the outbox event are one transaction; the processing time comes from `created_at`, so after a restart the worker finishes the payment once |
| Kafka redelivery | `processed_events (consumer, event_id)`: the same `eventId` is handled once per consumer |
| A second, different callback | The saga only acts on a booking still `PAYMENT_PENDING`; after it is decided, more results are ignored |
| Messages | `notifications_sent (hold_id, kind)` primary key: one message per outcome |

## Known limits

- The processor is a mock. With a real provider, the charge call itself must carry the idempotency key, as Stripe-style APIs do, so a retry after a timeout can't charge twice at the provider.
- The drill checks one hold per scenario. Concurrency at scale is covered by the k6 load test (U8), not here.
