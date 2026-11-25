# notification

- **Owner:** Sukruti
- **Port:** 3008
- **Responsibility:** Tells the user how their booking ended (email mocked as a log line), driven by Kafka events.

Run locally: `npm run dev -w @flashgate/notification` (needs `npm install` at repo root, and the compose Postgres + Kafka).
Tests: `npm test -w @flashgate/notification` (Postgres for most tests, Kafka for the end-to-end one; skipped if not reachable).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## How it works

Reads 4 topics through the shared idempotent consumer (S2): `booking-confirmed`, `payment-succeeded`, `payment-failed`, `inventory-released`. Each event maps to at most one message **kind**:

| Event | Message kind |
|---|---|
| `booking-confirmed` | `CONFIRMED`: "Your tickets are booked" + ticket ids |
| `payment-failed` (`deadline_exceeded`, `cancelled`) | `PAYMENT_TIMEOUT` (same rule as the saga's release reason) |
| `payment-failed` (any other reason) | `PAYMENT_FAILED`, with the card reason |
| `inventory-released` | its `reason`: `PAYMENT_FAILED`, `PAYMENT_TIMEOUT`, `EXPIRED`, `CANCELLED` |
| `payment-succeeded` | none: `booking-confirmed` follows and is the message that matters |

Sending = `INSERT INTO notifications_sent (hold_id, kind) ... ON CONFLICT DO NOTHING` in the **same transaction** as `processed_events`, then the mock email is logged. The primary key `(hold_id, kind)` means **one message per booking outcome**, not per event.

## Failure and restart behaviour

| What happens | Result | Checked by |
|---|---|---|
| Same event delivered twice (redelivery, outbox resend) | One email (`processed_events`, and `notifications_sent` as a second guard) | test, Kafka test |
| `payment-failed` and `inventory-released` about the same failure, in either order | One email | tests |
| Crash after the email, before commit | Both rows roll back; the retry sends once | test |
| Two copies of the service at once | One email (primary key) | test |
| Event without `userId` | Logged and counted (`no_user`), not retried | test |
| Postgres down | Retried with backoff by S2, then DLQ (replayable) | S2 |
| Restart | Already-handled events are skipped; no repeat emails | live: 10 drill bookings → 10 emails, restart → 0 |
| SIGTERM | Finishes the message in flight, closes Kafka and Postgres | `startWithCleanup` |

Nothing waits on this service: if it is down, bookings still confirm and release; messages go out when it is back.

**Known limit:** the mock email is logged inside the transaction, so if the commit fails right after, the retry may print the line again (still one row). A real provider would be called after commit with an idempotency key.

## Metrics

| Metric | Meaning |
|---|---|
| `notifications_sent_total{kind}` | Messages sent, by kind |
| `notifications_skipped_total{reason}` | `no_message` (e.g. payment-succeeded), `already_sent` (duplicate outcome), `no_user` (no userId) |
| `consumer_*`, `dlq_messages_total` | From the S2 consumer: duplicates, retries, DLQ, lag |
