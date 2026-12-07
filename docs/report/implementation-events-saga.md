# Report section: Implementation of events and the payment saga (outbox, Kafka consumers, saga, payment, notification) (#78)

> **Owner:** Sukruti. This is Sukruti's subsection of section V (Implementation, one subsection per slice) of the
> IEEE report (#78). Sections III-G to III-I give the overview; this subsection adds the details. D2 and D3, the drills
> for this slice, are in section VI (Table VI-3) and section IV-C and are only pointed to here.
> Citations `[s1]`–`[s3]` are new (they go after `u2` in the merged list); `[r1]`, `[r2]`, `[r3]`, `[r5]` and `[r7]` are
> from `architecture-integration.md`, `[j1]` from `implementation-booking-path.md`. The same text in LaTeX is in
> `implementation-events-saga.tex`.
> Describes three PRs that are still open. #124: the Kafka start-up retry (part 1) and 3 of the consumer helper tests.
> #125: part 5 (alerts and the oversell check) and 7 of the saga tests. #127: the admission slot paragraph (part 3)
> and 14 of the saga tests. If one is not merged, remove its lines and lower the counts in part 6.
> If #127 merges, sections IV-B and VII, which list releasing the admission lease from the saga as future work, need
> updating too.

## V-?. Events and the payment saga: outbox, Kafka consumers, saga, payment and notification

This slice carries a booking from "seats held" to its outcome (Sections III-G to III-I). It has four Node.js 22
services, the **outbox-publisher**, the **saga**, the mock **payment** service and **notification**, and the shared
Kafka and consumer helpers in `@flashgate/common`. Kafka delivers each message at least once, so the goal is that a
repeat, a crash or a restart at any point leads to the same end state: one charge, one outcome and one message per
booking.

### 1) Transactional outbox and publisher

A service writes each event into an `outbox` table in the transaction that changes its own state, so the change and
the event commit together or not at all [s1], [r2]. The envelope (`eventId`, `type`, `occurredAt`, `aggregateId`) is
built from the row's columns, so a resend always carries the same `eventId`.

The publisher polls every 200 ms. In one transaction it takes up to 100 unpublished rows in id order with
`FOR UPDATE SKIP LOCKED` [j1] (rows locked by another publisher are skipped, not waited for), sends them, and marks them
`published_at` **only after Kafka acknowledged them**. If Kafka fails or the process dies, the transaction rolls back
and the rows are sent again later. A row that can never be sent (unknown topic, invalid envelope) is set aside with
`failed_at` and the error, so it does not block the rows behind it. The producer is idempotent (`acks = all`, one
request in flight) and keys every message by the hold id, so all events of one booking go to the same partition and
stay in order [r3].

Each event topic has 3 partitions, so up to 3 copies of a consumer share the work, and a 1-partition `<topic>.dlq`.
Services create the topics at start-up, growing but never shrinking an existing one. Right after a create, Kafka can
briefly answer that the partition or its leader is not ready; start-up then retries every 100 ms for up to 5 s, and
any other error still fails at once.

### 2) Idempotent consumers, retries and the DLQ

Every consumer uses one shared helper. For each message it:

1. sends a message that is not JSON or not a valid envelope straight to `<topic>.dlq`, since retrying cannot help;
2. skips it if `(consumer, eventId)` is already in `processed_events`;
3. counts the attempt in `consumer_attempts` *before* running the handler, so the count survives a crash;
4. runs the handler and inserts into `processed_events` **in one transaction**, so the side effect and the "done"
   mark commit together [r7];
5. on failure, retries after an exponential backoff with equal jitter (each wait between half and all of 1, 2, 4, 8
   and 16 s) [s2], sending heartbeats so Kafka keeps the partition assigned;
6. commits the Kafka offset only after the message is handled, skipped or sent to the DLQ.

After 5 retries the message is **parked**: its original bytes, key and headers go to `<topic>.dlq`, with headers
naming the consumer, the error and the original offset. Because attempts are counted in PostgreSQL, a message that
keeps crashing the process is parked too. This is the dead letter channel of [r5]: one bad message cannot hold up its
partition. Parked messages are kept for 30 days and can be replayed (`npm run dlq`), which is safe to repeat because
every consumer drops an `eventId` it has already handled.

### 3) The payment saga

The saga [r1] is an orchestrator [r2] with one row per booking in `saga_state` (Table V-?). Neither of its two halves
keeps state in memory:

- **Event handlers** only record what happened and when the worker should act next (`next_attempt_at`).
- **A worker** claims due rows with a 30 s lease and `SKIP LOCKED`, so saga copies share the work and a dead copy's
  rows are taken over when its lease ends. For each row it does one HTTP step: charge, cancel at the deadline, give
  up, or confirm or release the seats in inventory.

Every step is idempotent (the charge carries a key scoped to the hold; inventory's confirm and release do nothing the
second time), so repeating a step after a crash is safe.

Seats are released **only for payment reasons**: the card failed (`PAYMENT_FAILED`) or payment did not finish by its
60 s deadline (`PAYMENT_TIMEOUT`). The deadline starts when the saga hands the charge to payment, not when the user
clicked Pay. When payment or inventory is down, the step is retried with backoff (0.5 s up to 30 s) instead: our
outage must not cost the user their seats. At the deadline the saga **cancels first**: `CANCELLED` or `FAILED` releases
the seats, and `SUCCEEDED` confirms them, so a payment that succeeded just before the deadline is never thrown away.
If payment has no record of the charge (`404`), the saga sends it again rather than release.

Two limits keep a backlog after an outage under control. A charge that could not be handed to payment within 15
minutes of the booking is given up (cancel first, then release as `PAYMENT_TIMEOUT`), so nobody is charged long after
leaving checkout. Each saga copy sends at most 20 charges per second, and confirms, releases and cancels are claimed
first.

When a booking ends, the saga also gives the user's admission slot back (Section III-D). `booking-created` carries the
waiting-room queue token, and for each confirmed or released booking the worker calls admission's release endpoint,
retrying with backoff like any other step. The next user in line is then admitted at once instead of when the slot
times out.

Some cases cannot be reconciled automatically, such as inventory refusing to confirm seats the user paid for. The saga
then records an **anomaly**: it logs the case, ends the row without guessing, and counts it in
`saga_outcomes_total{result="anomaly"}`, which pages an operator.

| Saga state | Moved there by | Next |
|---|---|---|
| `HELD` | `booking-created` | waits for Pay; `RELEASED` if the hold expires or the user cancels it |
| `PAYMENT_PENDING`, no deadline | `payment-requested` | worker sends the charge |
| `PAYMENT_PENDING`, deadline set | payment accepted the charge | waits for the result; worker wakes at the deadline |
| `CANCELLING` | deadline passed | worker asks payment to cancel, then decides |
| `CONFIRMED` | worker, after inventory confirmed | final; `booking-confirmed` written to the outbox |
| `RELEASED` | worker, after inventory released | final, with the release reason |

*Table V-?. Saga states. A decided outcome (`CONFIRM` or `RELEASE`) is stored before the inventory call, so a crash in
between repeats only that call. An anomaly also ends in a final state, with the error recorded and no event.*

### 4) Payment and notification

**Payment** stores a `PROCESSING` row and answers `202` at once. A worker finishes it later and writes
`payment-succeeded` or `payment-failed` in the same transaction as the status change. The idempotency key is unique
and a hold can have only one payment, so a retried charge returns the existing payment. A temporary processor error is
retried with backoff; the attempt count and next retry time are columns, so a restart retries on time. Payment never
completes a charge after its deadline, so a retry cannot race the saga's cancel.

**Notification** maps each outcome event to one message kind (`CONFIRMED`, `PAYMENT_FAILED`, `PAYMENT_TIMEOUT`,
`EXPIRED`, `CANCELLED`) and records it in `notifications_sent` in the same transaction as `processed_events`, so each
outcome is sent once (Section III-I). The email itself is mocked as a log line.

### 5) Alerts

Each failure in this slice that a user would feel raises a Prometheus alert: a parked message pages at once, and
messages still failing, payment worker errors, saga step errors and outbox publish errors raise warnings within
minutes. The saga also checks for oversold seats every 30 s using the same PostgreSQL view as the sale dashboard, and
pages on any; if the view cannot be read it reports the check as not run, never as 0. The newer alerts have runbooks
and promtool tests that check they fire, and stay quiet on a short blip.

### 6) Testing

The slice has 131 tests that run in CI against real PostgreSQL and Kafka: consumer, DLQ and Kafka helpers 29,
outbox-publisher 17, saga 46, payment 27, notification 12. The key ones:

- **Publisher:** a crash before Kafka accepts a batch marks nothing; a crash after it resends the rows with the same
  `eventId`; two publishers never send the same row twice; a bad row does not block the rows behind it.
- **Consumer:** a failing handler rolls back each try and succeeds once; a message that keeps failing is parked after
  5 retries; a replayed message is handled exactly once. Start-up retries only on "not ready" answers.
- **Saga:** the card-declined, timeout, late-success and `404`-on-cancel paths; old charges are given up; a backlog of
  charges does not delay confirms and releases; an unreadable oversell view is reported as not checked; a finished
  booking frees its admission slot exactly once, also when admission is down or a saga copy crashes.
- **Payment:** the same key again returns the same payment, charged once; two workers never finish one payment twice;
  processor errors are retried, then given up with one `payment-failed`.

Drills D2 (crashes and a full replay of every message) and D3 (every kind of duplicate) test these guards together on
the full stack (Table VI-3).

### 7) Trade-offs

- **At-least-once plus deduplication.** Kafka's exactly-once transactions do not cover the PostgreSQL side effects
  [s3], so each consumer records `processed_events` instead, at one extra row per message and consumer.
- **A shared database.** The outbox, `processed_events` and the saga's state live in the same PostgreSQL database as
  the business tables, which keeps each step to one local transaction but couples the services' schemas.
- **Outages delay, never fail.** A long payment outage leaves users waiting at checkout (up to the 15-minute limit)
  rather than losing seats they may already have paid for.
- **Humans handle what cannot be reconciled.** Parked messages are replayed by an operator, and anomalies need a
  refund by hand. A hold that stays `PAYMENT_PENDING` because its `payment-requested` never reached the saga is not
  released automatically either, since that could free seats the user paid for; detecting such holds is future work.
- **One Kafka broker.** Topics are not replicated, so the broker is a single point of failure; the outbox keeps
  events safe while it is down, but nothing moves until it is back.

## References (new in this section)

[s1] C. Richardson, "Pattern: Transactional outbox," microservices.io. [Online]. Available: https://microservices.io/patterns/data/transactional-outbox.html

[s2] M. Brooker, "Exponential Backoff and Jitter," AWS Architecture Blog, Mar. 2015. [Online]. Available: https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/

[s3] Apache Software Foundation, "Message Delivery Semantics," *Apache Kafka 4.4 Documentation*. [Online]. Available: https://kafka.apache.org/44/design/design/#message-delivery-semantics
