# D2 drill: kill the saga and notification mid-flow, no duplicates (#27)

- **Owner:** Sukruti
- **Result:** **PASS** (Nov 26, on `main` at `c6a16b6`)
- **Script:** `drills/d2/drill.sh`, about 2 minutes, exit code 0 means pass

## What it proves

A consumer can crash at any moment (`kill -9`, no clean shutdown) or receive every message again, and still:

- no booking gets stuck;
- nobody is charged twice;
- every booking ends with exactly one outcome event;
- every user gets exactly one message.

## How to run

```bash
npm install
docker compose -f infra/docker-compose.yml up -d postgres kafka redis
./drills/d2/drill.sh            # logs go to a temp dir; set D2_LOGS=/some/dir to keep them
```

Ports 3004–3009 and 3016 must be free. Each run uses 80 seats of `evt-demo-1`.

## What the drill does

**Part 1, chaos.** Starts the real inventory, booking, payment, outbox-publisher, two saga copies and notification. Then it sends 40 bookings in about 6 seconds:

| Card | Bookings | Expected end |
|---|---|---|
| `tok_visa` (30% temporary processor errors, retried) | 28 | CONFIRMED |
| `tok_chargeDeclined` | 8 | RELEASED, PAYMENT_FAILED |
| `tok_slow` (never answers inside the 8 s deadline) | 4 | RELEASED, PAYMENT_TIMEOUT |

While the bookings are in flight, the drill crashes the consumers:

- `kill -9` one saga copy every ~2 s and restart it ~1 s later (alternating copies);
- `kill -9` notification once;
- `kill -9` **both** saga copies at the same time at the end.

That is 13 kills in about 25 seconds.

**Part 2, forced redelivery.**

1. Stop the sagas and notification.
2. Reset their Kafka consumer groups to the **earliest** offset, as if every offset commit had been lost.
3. Stop inventory and payment, so any real repeated work would fail loudly.
4. Check the reset really happened (messages to replay > 0), restart the consumers, and compare the database before and after.

The script also stops within 30 s if any service fails to start (for example when `npm install` was not run).

## Results (Nov 26 run)

| Check | Result |
|---|---|
| Bookings stuck (not CONFIRMED or RELEASED) | 0 ✅ |
| Holds with more than one payment (double charge) | 0 ✅ |
| Confirmed holds without exactly 1 `booking-confirmed` | 0 ✅ |
| Released holds that also have a `booking-confirmed` | 0 ✅ |
| Released holds without exactly 1 `inventory-released` | 0 ✅ |
| Saga state and inventory hold state disagree | 0 ✅ |
| Confirmed but payment not SUCCEEDED | 0 ✅ |
| Users with a message count other than 1 | 0 ✅ |
| Seats sold = 2 × confirmed | 56 = 56 ✅ |
| Events processed twice by one consumer | 0 ✅ |
| **Replay:** database unchanged (outbox, payments, notifications, processed events, saga and hold states) | identical ✅ |
| **Replay:** errors in the consumer logs | 0 ✅ |
| **Replay:** duplicates skipped (every replayed message) | saga 336 + 399 = 735, notification 485 ✅ |

Outcomes matched the cards exactly: 28 CONFIRMED, 8 PAYMENT_FAILED, 4 PAYMENT_TIMEOUT. All 40 were finished and notified 38 s after the load ended.

The local Kafka topics had 3 partitions in this run (grown while testing the partition change), so both saga copies shared the replay. An earlier run on 1-partition topics passed the same checks; there, one saga copy read everything and the other waited as a standby.

## What we saw, and why it is fine

- **Consumers paused during rebalancing.** In the 1-partition run, for about 15 s after the kills 20 bookings had no saga row yet: each kill makes Kafka rebalance the consumer group, and `booking-created` waited. No message was lost; the saga processed them all once the group settled.
- **Processor errors were retried.** The 30% temporary processor errors were retried inside the deadline (7 retries in this run), so every `tok_visa` booking still confirmed. A card can still fail 3 times in a row (about 3% per booking at 30%); it is then released as PAYMENT_FAILED, which the checks accept.
- **Late events were ignored.** The saga ignored events that arrived after it had already decided, e.g. a `payment-succeeded` after the timeout's cancel-first check had already confirmed. It logged them as `ignored`, with no second action.
- **Replays changed nothing.** In part 2, every replayed event was skipped by `processed_events` before any handler ran, so the database snapshot stayed identical even with inventory and payment down.

An earlier run (Nov 25, before the processor retries were merged) also passed all checks. Its logs showed:

- each step ran once per booking (40 charges, 28 confirms, 12 releases);
- 14 `payment-succeeded` events arrived late because of rebalancing and were ignored.

## Why it holds

| Failure | What protects it |
|---|---|
| Saga crashes between steps | Progress is in `saga_state` (status, `next_attempt_at`, lease), not in memory; the other copy or the restarted one continues |
| Two saga copies want the same row | Lease claim with `FOR UPDATE SKIP LOCKED` |
| Saga resends a charge after a crash | Same `Idempotency-Key`; payment returns the existing payment |
| Event delivered again | `processed_events (consumer, event_id)` in the same transaction as the handler |
| Notification gets two events about one outcome | `notifications_sent (hold_id, kind)` primary key |
| Timeout races a late success | Cancel-first: at the deadline the saga asks payment to cancel; if the payment already succeeded, it confirms instead of releasing |
