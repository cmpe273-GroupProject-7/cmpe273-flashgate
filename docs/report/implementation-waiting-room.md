# Report section: Implementation of the waiting room (ingress and admission) (#78)

> **Owner:** Thanzeel. This is Thanzeel's subsection of section V (Implementation, one subsection per slice) of the
> IEEE report (#78), and comes first in section V. Sections III-C and III-D give the design; this subsection adds the
> details. No new citations: `[q1]` is from `implementation-read-side.md`, `[r6]`, `[r9]` from
> `architecture-integration.md` and `[i5]` from `related-work.md`. The same text in LaTeX is in `implementation-waiting-room.tex`.

## V-A. Waiting room: ingress and admission

Sections III-C and III-D give the design of the waiting room. This subsection describes how it is built.
Two Node.js 22 services implement it. **Ingress** (three replicas behind the proxy) puts users in line and reports
their place. **Admission** lets them out of the line. Neither keeps state in memory that another copy would need:
all of it is in Redis, under the per-event keys of `contracts/redis-keys.md`, and every change to more than one
key is a single Lua script [r6]: join and re-join in ingress, admit and release in admission.

### Joining the line

`POST /queue/join` first decides who is joining. With a session cookie (Section V-B), the
user is the signed-in user and any user id in the body is ignored. Without one, the body's user id is used, unless
`AUTH_REQUIRED=true`, in which case the join is refused with `401 sign_in_required`. Event and user ids
must match `^[A-Za-z0-9_.@-]{1,64}$`. Besides catching bad input, this keeps a client from injecting a
`}` that would move a key into another hash slot.

On AWS, ingress also refuses joins for events that do not exist (`404 unknown_event`). It checks the event id
against the event list that the projector keeps in Redis, cached for 5 s, so a crowd of joins costs no extra Redis
calls. If the list is missing (the projector has not started), joins are allowed: an outage of the read side must not
stop a sale.

The join script itself (Section III-C) returns a triple: the user's queue token, the sequence number, and
whether the place was new. The queue token is `base64url(eventId)` followed by 16 random bytes. It is opaque to
clients, but the prefix lets any replica find the event's keys from the token alone, so `/queue/status` needs no
event id and no sticky sessions. The user's key `{evt:E}:user:<userId>` lives for
6 h, which bounds how long a user can hold a place without coming back.

**Re-joining after admission.** A user who was admitted but never reserved used to be locked out: their user key
still pointed at the old queue token, so every join returned a token that had already left the line (issue #92).
Now, when the join script returns a token that is no longer in the queue, ingress reads the token's state. If the user
is `ADMITTED` with an admission token whose `exp` has passed or that was already spent on a reservation (the gateway's
`admission:used:<jti>` key exists), or the token is `EXPIRED`, a second
script puts the user at the back of the line with a new token and a new sequence number. Ingress has no signing
secret, so it reads `exp` without checking the signature; that is safe because the result only decides whether
to re-queue, and the gateway still verifies every token it accepts. The re-join script is a compare-and-swap on the
user key: it creates a new place only if the key still holds the old token. If 50 re-joins race across 5 ingress
nodes, one creates the new place and the other 49 get its token. A user whose admission token is still valid and unused gets
the same token back and is not re-queued. Counting a spent pass as used up makes one pass one turn: before, a user
who had already bought was shown "admitted" again with a pass the gateway could only refuse
(`token_already_used`). The web app also remembers each user's latest booking per event, so pressing *Join* while
that booking is still open leads back to it instead of into the line (Section V-D).

### Following one's place

`GET /queue/status` reads three things in one `MULTI`: the token's rank in `:queue`, its entry in
`:admitted`, and the current admission rate. A ranked token is `WAITING` with
`position = rank + 1` and an estimated wait of ⌈position / r⌉ seconds, where r is the rate
admission last published (10 users/s if none). An admitted token is `ADMITTED` and carries the admission
token. A token in neither is `EXPIRED`.

`GET /queue/stream` sends the same payload as Server-Sent Events [q1] every second and closes the stream
once the state is no longer `WAITING`. Each tick is a fresh read from Redis, so a stream cut by a dead replica
resumes on another replica with the same token and loses nothing. The React client opens the stream after one status
call. If the stream errors, it falls back to polling `/queue/status` every 3 s. Its join call is retried on
`502`, `503` and `504`, which the proxy can return for a moment while it notices that a replica
is gone; join is idempotent, so the retry cannot create a second place.

### The admission loop

Admission runs one loop per replica, every 200 ms. Each tick:

1. computes the rate r from the feedback factor (below);

2. adds r × elapsed time to the event's token bucket [i5], capped at a burst size equal to the base rate,
   so an idle period banks at most one second of admissions;

3. admits n = min(⌊tokens⌋, 500, cap − in-flight) users, oldest first;

4. spends tokens only for users actually admitted, and publishes r to `{evt:E}:admit_rate` for the
   ingress wait estimate.

Admitting n users takes two round trips and one script. Admission reads the n lowest scores from `:queue`
and their owners from `:owners`, and signs an admission token for each: an HS256 JWT [r9] with the claims
`sub`, `eid`, `qt` (the queue token), `seq`, a random `jti` and a 300 s expiry. The
admit script then clears expired leases and, for each user in order, stops if the in-flight cap is reached; otherwise
it runs `ZREM` on `:queue` and, only if that removed the user, writes `:admitted`, appends to
`:admission-order` and adds a lease. A queue entry with no owner is dropped instead of blocking the line. The
loop checks the cap before it signs, and the script checks it again, so several admission replicas never exceed it
together. Users the cap stopped stay in `:queue` in their place; their pre-signed tokens are thrown away.

Events are found by `SCAN` for `{evt:*}:queue` every 5 s. An event with nobody waiting and nobody in
flight leaves the loop, so a finished sale, or an event id made up by a script, does not cost Redis calls on every tick.
The next join brings it back.

**Leases.** A lease lasts as long as the admission token (300 s) by default: once the token has expired the user
can no longer reserve, so holding the slot longer would only keep the next user out. When a booking ends, the slot is
freed at once: the gateway passes the token's `qt` claim to booking, `booking-created` carries it, and the
saga calls `POST /admission/release` once the booking is `CONFIRMED` or `RELEASED`
(Section V-C). The release script removes the lease and rewrites the in-flight count; releasing an
unknown or already-expired lease changes nothing.

### Backpressure

When `PROMETHEUS_URL` is set, as it is in Docker Compose and on AWS, admission polls Prometheus every 5 s with
the four instant queries of `contracts/metrics.md`, run in parallel with a 2 s timeout. Table <a href="#tab:backpressure" data-reference-type="ref" data-reference="tab:backpressure">1</a>
lists them with their default thresholds; each one can be changed with an environment variable. Each signal scores
1 at or below "ok", 0 at or above "bad" and linearly in between, and the factor f is the lowest score. A worse
f is applied at once. A better one rises by at most 0.2 per poll, so after an overload full speed returns over
about 25 s instead of in one step that would push latency straight back up. With the defaults (r_base = 10,
r_min = 1 user/s), the line keeps moving even at f = 0.

Missing data never speeds admission up. If Prometheus is down or a query fails, the poll throws and the loop keeps its
current rate. A query with no data (no traffic yet, or `NaN`) keeps that signal's last score, which starts
at 1, so an idle system admits at the base rate. Only the tick that polls waits for Prometheus; the other ticks use the
cached factor. `GET /admission/status` shows the rate, the factor and each signal's latest value and score.

*Table V-1. Backpressure signals from booking and inventory (rates over 30 s) and their default thresholds.*

| Signal                |    ok |   bad |
|:----------------------|------:|------:|
| DB query latency, p95 | 0.1 s | 0.5 s |
| DB query errors       | 0.1/s |   2/s |
| DB queries in flight  |    10 |    40 |
| Booking 5xx ratio     |    1% |   10% |

Backpressure signals from booking and inventory (rates over 30 s) and their default thresholds.


The in-flight threshold follows from the connection pool: each service has 10 PostgreSQL connections, so past about 10
queries in flight, queries are waiting for a connection rather than running.

### Metrics

Ingress exports `queue_joins_total` by outcome (created, duplicate, unknown event, sign-in required) and
`queue_depth` per event. Admission exports `admission_rate`, `admission_admitted_total` and
`admission_inflight` per event. These are the waiting-room panels of the Grafana dashboard (Fig. 2).

### Testing

The 25 ingress tests and 32 admission tests run against a real Redis. They check that:

- **Order:** 500 concurrent joins through 5 simulated ingress nodes get sequence numbers 1–500 with no gaps or
  repeats, and admission order equals join order over the whole queue, also with concurrent admitters
  (`:admission-order`).

- **One place per user:** 50 concurrent joins by one user give one place; 50 concurrent re-joins after expiry
  give exactly one new place; a user with a valid admission token is not re-queued.

- **Admission:** concurrent admitters never admit anyone twice and never exceed the in-flight cap; leases expire
  and releases free a slot for the next user; the bucket banks at most *burst* tokens while idle.

- **Backpressure:** latency injected into the metrics lowers `admission_rate` and the admissions per
  second, and recovery raises them step by step; Prometheus being down keeps the rate.

At system level, `npm run check:fifo` sends 600 concurrent joins through the proxy and checks that all three
replicas answered, that the joins got one gap-free order and that repeated joins got the same token. Drill D1 kills an ingress replica during a join burst
(Section IV-C).

### Trade-offs

- **Read, sign, then write.** Redis Lua cannot compute an HMAC, so tokens are signed between reading the head
  of the line and the admit script. A token signed for a user that another admitter took first, or that the cap
  stopped, is wasted CPU, never a second admission.

- **The wait estimate is a guess.** It divides the position by the current rate, so it is too low when
  backpressure lowers the rate later, or when the in-flight cap pauses admission.

- **One slot per sale.** The sequencer and the queue of one event share one Redis slot, so one sale cannot
  grow past one Redis node (Section VII).
