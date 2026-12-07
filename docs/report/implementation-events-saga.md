# Report section: Implementation of events and the payment saga (outbox, Kafka consumers, saga, payment, notification) (#78)

> **Owner:** Sukruti. This is Sukruti's subsection of section V (Implementation, one subsection per slice) of the
> IEEE report (#78). Sections III-G to III-I give the overview; this subsection adds the details. D2 and D3, the drills
> for this slice, are in section VI (Table VI-3) and section IV-C and are only pointed to here.
> Citations `[s1]`–`[s3]` are new (they go after `u2` in the merged list); `[r1]`, `[r2]`, `[r3]`, `[r5]` and `[r7]` are
> from `architecture-integration.md`, `[j1]` from `implementation-booking-path.md`. The same text in LaTeX is in
> `implementation-events-saga.tex`.
> #124, #125 and #127 are all merged, so every part described here is on main. Sections IV-B, VI-G and VII were
> updated for #127 along with the waiting-room subsection.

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

**Failure scenarios.** The unit tests check each guard alone. Seven failure scenarios check them together on the full
stack, by breaking one part of this slice on purpose while bookings are in flight; each ends in PASS or FAIL
(Table V-?). F6 and F7 are drills D2 and D3, scripts in the repository (`drills/d2`, `drills/d3`; Table VI-3).
F1 to F5 run on the full Docker Compose stack: they stop or kill one component in the middle of steady booking
traffic, start it again and wait for every booking to finish. Each booking in that traffic is a full user flow (join
the line, reserve, pay), and each of F1 to F5 checks three kinds of things:

- **What users saw:** the HTTP answers during the fault (an error counts as a failure).
- **That the fault hit live work:** for example, charges or messages really were waiting while the component was
  down. A run in which the fault touched no booking proves nothing, so it fails.
- **That nothing went wrong in the data:** 12 correctness rules, each a SQL count over PostgreSQL, are taken before and
  after the run and none may grow. The rules are: no seat held or sold without a matching hold (oversell); no sold seat
  without a booking row; no successful payment on a hold that is not confirmed; exactly one `booking-confirmed` per
  confirmed hold; exactly one `inventory-released` per released or expired hold; the saga agrees with the hold; every
  hold has a saga row; exactly one message per finished hold; no saga left in flight; no outbox backlog; no outbox
  poison rows; no consumer message still failing.

F1 to F5 and F7 were run on Dec 7, 2026, on the code of `main` together with PRs #124 to #127 (all merged since); F6
was run on Nov 26, 2026. Each result below is from one run.

| | Scenario | Fault injected | Result |
|---|---|---|---|
| F1 | Payment outage | `docker stop` payment for 30 s during one booking every 2 s | 9/9 checks: 33/33 `CONFIRMED`, users saw 0 errors, up to 13 charges waited, none lost a seat, backlog cleared 26 s after the restart, one payment and one message each |
| F2 | Retry storm | `docker stop` payment for 30 s during one booking per second, then all waiting charges retry at once | 6/6 checks: 40/40 `CONFIRMED`, users saw 0 errors, 31 charges waiting at the restart reached payment over 27.5 s (at most 6 in one second), 0 payment errors, one payment each |
| F3 | Kafka down | `docker stop` the only Kafka broker for 33 s during one booking every 2 s | 6/6 checks: 26/26 `CONFIRMED`, users saw 0 errors, 36 events waited in the outbox, all sent within 10 s of the restart, one message each |
| F4 | Notification down | `docker stop` notification for 27 s during one booking every 3 s | 6/6 checks: 15/15 `CONFIRMED`, users saw 0 errors, Kafka lag rose to 18, caught up 12 s after the restart, exactly one message each |
| F5 | Saga crash | `docker kill` the saga for 10 s during one booking every 2 s | 5/5 checks: 22/22 `CONFIRMED`, users saw 0 errors, 6 paid bookings were waiting at the restart, each finished with one payment |
| F6 | Consumer crashes and full replay (drill D2) | 13 `kill -9` on the two saga copies and notification in 25 s during 40 bookings, then every message delivered again | 13/13 checks: every booking `CONFIRMED` or `RELEASED` as its card dictates (28 confirmed, 8 declined, 4 timed out), no double charge, one message per user; the replay changed nothing (735 saga and 485 notification duplicates skipped) |
| F7 | Duplicate payments (drill D3) | 10 identical Pay clicks, 10 concurrent saga charges, a resent payment result, payment killed mid-charge | 42/42 checks: in each case exactly 1 charge, 1 confirmation, 1 message |

*Table V-?. Failure scenarios for this slice. In F1 to F5 all 12 correctness rules stayed unchanged.*

- **F1, payment outage.** Pay still answered `202`, since it only records the request. The saga's charges waited and
  were retried with backoff, jitter and the same idempotency key; no hold expired meanwhile, so nobody lost a seat.
  This is the "outages delay, never fail" trade-off below, measured.
- **F2, retry storm.** Without jitter, the 31 waiting charges would retry in bursts that could knock
  payment over again. Randomized retry waits [s2] and the saga's per-second charge cap spread them out. (A Nov 28 run
  failed only because the test booked a sold-out concert.)
- **F3, Kafka down.** Reserve and Pay do not need Kafka: each writes its events to the outbox table in the same
  transaction as the change, and the publisher sent them once the broker was back. (A Nov 28 run failed on a projector
  bug, negative seat counts from replayed events, fixed on Dec 3 by recounting seats from PostgreSQL.)
- **F4, notification down.** Nothing waits for the message, so bookings kept confirming while events waited in Kafka.
  Each message was sent once because it is recorded in the same transaction as the event it handles. (A Nov 28 run
  failed on the same projector bug as F3.)
- **F5, saga crash.** The saga's state and leases are PostgreSQL rows, not memory, so the restarted process finished
  every waiting booking. Confirmations resumed 21 s after the restart because Kafka waits up to 30 s (its default
  session timeout) for the killed consumer to time out. (A Nov 28 run failed because the kill hit no booking in flight.)
- **F6, consumer crashes and full replay (drill D2).** Test cards decide the outcome: succeed (with 30% temporary
  errors), declined, or too slow. After the kills, the drill resets the consumer groups to the earliest offset and
  stops inventory and payment, so any repeated work would fail loudly; every replayed message was skipped by
  `processed_events` and the database stayed identical.
- **F7, duplicate payments (drill D3).** Four cases: duplicate Pay clicks (a second tab with a new key gets `409`),
  duplicate and racing saga charges, a resent `payment-succeeded`, and payment killed mid-charge (the restarted worker
  finished the same payment). Each case is checked for exactly 1 payment, 1 confirmation, 1 booking and 1 message.

These are single runs on one laptop, with the services as single local processes, so they show that the slice
recovers correctly, not how fast it would recover in production. The 30 s wait in F5 is not a laptop effect: it is
Kafka's default session timeout. A network partition of payment (slow or lost answers instead of a stopped service)
was planned but not built, so it is not tested.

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
