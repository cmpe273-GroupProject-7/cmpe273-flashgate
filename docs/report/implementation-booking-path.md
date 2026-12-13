# Report section: Implementation of the booking path (gateway, booking, inventory) (#78)

> **Owner:** Juilee. This is Juilee's subsection of section V (Implementation, one subsection per slice) of the IEEE
> report (#78), including drill D4, which the evaluation's drill table points to. Section III-E/F gives the
> overview; this subsection adds the details. Citations `[j1]`–`[j3]` are new: merge them into the report's single
> reference list (after `architecture-integration.md`'s `[r1]`–`[r9]`) and renumber.
> The same text in LaTeX is in `implementation-booking-path.tex`.

## V-?. Booking path: gateway, booking and inventory

The booking path turns an admission token into seats. **Inventory** owns the seats in PostgreSQL and is the only
service that locks them. **Booking** is the API for reserve, pay, status and the signed-in user's list of bookings. The **gateway** sits in front of booking
and lets each admission token buy exactly one reservation. All three are Node.js 22 services. Every seat is a row in
`tickets` (`AVAILABLE`, `HELD` or `SOLD`, plus the owning hold). Every hold is a row in `holds` with its deadline
`expires_at` and its state (Table V-?). Partial indexes cover the hot queries: an event's free seats, a hold's seats,
and `HELD` holds by deadline.

### 1) Inventory: a hold can never oversell

A hold is one transaction:

1. Insert the hold row with `ON CONFLICT DO NOTHING`. If the hold id already exists, return that hold, so a retried
   call never takes more seats.
2. `SELECT id FROM tickets WHERE event_id = $1 AND status = 'AVAILABLE' ORDER BY id LIMIT $n FOR UPDATE SKIP LOCKED`.
   Seats locked by a concurrent request are skipped, and the scan continues until enough free seats are locked [j1].
3. If fewer than `n` seats come back, roll back (the hold row too) and answer `409 sold_out`. Holds are all or nothing.
4. Otherwise mark the seats `HELD` and commit.

A seat changes owner only inside a transaction that holds its row lock, and only while it is `AVAILABLE`, so no seat
can be sold twice. Because requests skip each other's locks, a burst of buyers never queues behind one lock. The cost
is a brief *under*-sell: if the last seats are locked by a request that is about to roll back, another request can
get `sold_out` for seats that free up a moment later. For a flash sale that is acceptable, and an oversell is not.

`confirm` and `release` first lock the hold's row, so calls on one hold run one at a time and a repeat changes
nothing. `confirm` marks the seats `SOLD` and writes the `bookings` row. Every release (payment failed, payment timed
out, cancelled, expired) frees the seats and writes exactly one `inventory-released` event in the same transaction.

**Creating events.** Besides the events seeded with the database, an admin can create events from the web page. The
gateway accepts `POST /admin/events` only from a signed-in user whose email is on its `ADMIN_EMAILS` allow-list
(`401` without a session, `403` for anyone else), even when sign-in is otherwise optional, and passes the request
to inventory. Inventory checks the fields and inserts the event and its general-admission seats `GA-1` to `GA-n`
(at most 5,000) in one transaction, so an event never exists without its seats; a repeated id gets `409`. The
gateway then asks the projector to add the event to the read model, so it can be browsed and joined at once.

| Hold state | Moved there by | When |
|---|---|---|
| `HELD` | inventory, on reserve | seats locked |
| `PAYMENT_PENDING` | booking, on Pay | before `expires_at` |
| `CONFIRMED` | inventory, called by the saga | payment succeeded |
| `RELEASED` | inventory, called by the saga or a cancel | payment failed, timed out, or cancelled |
| `EXPIRED` | inventory's expiry worker | still `HELD` after `expires_at` |

*Table V-?. Hold states. Seats are `HELD` in the first two, `SOLD` once confirmed, and `AVAILABLE` after a release or expiry.*

### 2) Booking: idempotent reserve without a distributed transaction

Inventory commits a hold in its own transaction, so booking cannot write the hold and its `booking-created` event in
one database transaction. Instead booking **derives every id from the request**. The hold id is a UUID built from a
SHA-256 hash of the user id and the client's `Idempotency-Key` [j2], [j3]; the event id is a hash of the hold id.
Reserve asks inventory for that hold, then, in its own transaction, inserts `booking-created` (with
`amountCents` = price × seats) using `ON CONFLICT DO NOTHING`. If booking crashes between the two steps, the client's
retry with the same key reaches the same hold and writes the missing event. If nobody retries, the hold expires. A
retry can never hold or emit twice. Redis only caches the response for 24 h; the derived ids, not the cache, carry
the identity, so retries stay safe even if the cache is lost.

**Pay** is one transaction: lock the hold, check it is `HELD` and not past `expires_at`, move it to `PAYMENT_PENDING`
and insert `payment-requested` with an id derived from the hold and the key. A repeat with the same key finds its own
event and gets `202` again; another key gets `409`. Because booking checks the deadline itself, nobody can pay for
seats that are due back on sale, even while the expiry worker is down.

**The user's bookings.** `GET /bookings` lists the signed-in user's holds, newest first, for the profile page. The
gateway answers `401` without a session; otherwise it passes booking only the session's user, and booking is
reachable only through the gateway, so the list can never show someone else's holds. Each entry has the event, the
seats, the status and the amount, taken from the hold's `booking-created` row, because a released or expired hold
no longer owns its seats. An index on `holds (user_id, created_at DESC)` serves the query; booking creates it at
start-up, because deploys do not re-run `schema.sql` on the existing AWS database.

### 3) Gateway: one admission token, one reservation

The gateway checks the request before it consumes the token: signature and expiry (`401`), body and
`Idempotency-Key` (`400`), then that the token's user and event match the request (`403`). Only then does one Lua
script run `SET admission:used:<jti> <Idempotency-Key> NX EX <remaining lifetime>` and compare the stored key. A
different key gets `409 token_already_used`; the same key is forwarded and booking replays the original hold. So a
malformed or mismatched request can never burn the real user's token, and a lost response can always be retried.
The token stops at the gateway. Booking receives the key, the token's `seq` for the FIFO check, and the user's queue
token, which it copies into `booking-created` so that the saga can free the user's admission slot when the booking
ends (Section V-A). The `admission:used:<jti>` key has a second reader: when a user joins again, ingress treats a
pass that already bought a reservation like an expired one and puts the user at the back of the line, so one pass
is one turn (Section V-A).

### 4) Sign-in: reservations bound to a person

Without sign-in, the user id is whatever the client sends, so an admission token that leaks (copied out of a browser,
say) can be spent by someone else. The gateway therefore signs users in without a password. `POST /auth/code` emails
a 6-digit code drawn with `crypto.randomInt` and keeps only its HMAC in Redis, for 10 minutes. One Lua script applies
every limit atomically: one code per address every 30 s, five per hour, and 20 requests per client address per 10
minutes. `POST /auth/verify` compares and burns the code in one script, so a code works once and the fifth wrong
guess burns it, even when the guesses arrive in parallel. Success sets a session cookie: an HS256 JWT [r9] that is
`HttpOnly` and `SameSite=Lax` (and `Secure` on AWS), valid for 12 h.

Ingress then queues the signed-in user and ignores the user id in the body, and the gateway replaces the body's user
id with the session's before the token check. A token issued to someone else fails the user check with `403` and is
**not** burned, and booking answers `404` for another user's hold on Pay and status. Sign-in is optional by default
(`AUTH_REQUIRED=false`), so the load test and the drills run unchanged; one variable makes it mandatory.

### 5) Expiry, metrics and alerts

Every inventory instance runs an expiry worker. Every second it takes up to 100 `HELD` holds past `expires_at`, oldest
first, with `FOR UPDATE SKIP LOCKED`, and releases them with reason `EXPIRED`, so replicas share the work and skip
holds that a confirm, release or Pay is busy with. `PAYMENT_PENDING` holds are left to the saga. Holds last 300 s by
default.

Booking and inventory time every transaction and export the DB latency, error and in-flight metrics that admission's
backpressure reads (Section III-D). A `sold_out` rolls its transaction back but is **not** counted as a DB error;
otherwise a sell-out would look like database trouble and slow admission at the busiest moment.

The path is also watched end to end. A row of the Grafana overview follows a reservation through it: the gateway's
token checks by outcome and its failed calls to booking, booking's reserve and Pay outcomes with holds created and
payments started, and inventory's hold outcomes and expired holds. Each booking-path alert (booking 5xx, gateway
cannot reach booking, slow or failing DB queries) links to a runbook with the first checks to make. We added one alert
for a failure that returns `401`s rather than 5xx: an `ADMISSION_SECRET` rotated on admission but not on the gateway
refuses every admitted user, and no 5xx alert notices. It fires when more than half of the token checks fail, with a
traffic floor so a few forged tokens on an idle system do not page anyone; `promtool` unit tests check both cases.
The internal inventory API is specified in OpenAPI, and a test fails if its routes, error codes or limits drift from
the code.

### 6) Testing

The three services have 86 tests that run in CI against real PostgreSQL and Redis; booking's tests use a real
inventory, and one goes through the real gateway. The key ones:

- **No oversell:** 1000 parallel holds through 4 inventory instances (separate connection pools) on 500 seats.
  Exactly 500 succeed and no seat is held twice, in about 2 s. Mixed quantities never give partial holds.
- **Races:** confirm racing release on one hold always has exactly one winner. 4 instances expiring 200 holds at once
  expire each exactly once.
- **Idempotency:** 20 concurrent reserves with one key give one hold and one event; a crash between hold and event is
  repaired by the retry; 10 concurrent Pays start one payment; 50 concurrent reserves with one token reach booking once.
- **Sign-in:** parallel wrong guesses never get more than five tries at one code, a spoofed `X-Forwarded-For` does
  not escape the per-address limit, and another user's admission token is refused without being burned.
- **Ownership and admin:** the bookings list shows only its own user's holds; the admin route refuses a missing
  session (`401`) and a non-admin (`403`) before anything reaches inventory; a repeated event id gets `409`.

Each guard was also removed on purpose to check that the tests catch it. Without `SKIP LOCKED` row locking, all 1000
holds "succeeded"; without the worker's lock, 200 holds were expired 580 times; with random hold ids, or without
`ON CONFLICT DO NOTHING`, the retry tests failed.

### 7) Trade-offs

- **Derived ids instead of a distributed transaction.** Every crash window closes by a retry or by expiry. The one
  visible gap: after a crash with no retry, consumers can see `inventory-released` for a hold whose
  `booking-created` was never sent. The saga tolerates this; the read model would add those seats back without ever having removed them.
- **A shared database.** Booking and inventory share one PostgreSQL database, and Pay updates `holds` directly. That
  keeps Pay to one transaction, at the cost of coupling the two schemas.
- **Leases outlived checkouts.** A user whose hold was confirmed, released or expired kept an admission lease until it
  timed out (then 600 s). D4 and the load test both showed it (Section IV-B). The saga now releases the lease when a
  booking ends (Section V-A).
- **Seats are not chosen by section yet.** Events can now have sections in price tiers, which the read side shows on
  a seat map (Section V-D). A hold still takes the lowest-numbered free seats of the whole event, and booking prices
  them at the event's price. Reserving from a chosen section at its own price needs a section filter in the hold
  query and the section's price in `booking-created`; it is future work (Section VII).

### 8) Drill D4: abandon a checkout

On the full Docker stack, a user reserved 2 seats through the waiting room and never
paid, with holds shortened to 20 s. In 2 of 2 runs, all 30 checks passed:

- the hold expired 2 s after its deadline (including the script's 1 s polling), and its seats were back on sale with
  exactly one `inventory-released` event (reason `EXPIRED`);
- the saga, the read model and the notification service agreed: saga `RELEASED`, availability back to its starting
  value, and one `EXPIRED` message;
- a late Pay got `409` and charged nothing, and the next user bought exactly the abandoned seats;
- with inventory killed past a hold's deadline, Pay was still refused, and the hold expired exactly once after the restart.

## References (new in this section)

[j1] PostgreSQL Global Development Group, "SELECT: The Locking Clause," *PostgreSQL 16 Documentation*. [Online]. Available: https://www.postgresql.org/docs/16/sql-select.html#SQL-FOR-UPDATE-SHARE

[j2] J. Jena and S. Dalal, "The Idempotency-Key HTTP Header Field," IETF Internet-Draft draft-ietf-httpapi-idempotency-key-header, work in progress.

[j3] K. Davis, B. Peabody, and P. Leach, "Universally Unique IDentifiers (UUIDs)," IETF RFC 9562, May 2024.
