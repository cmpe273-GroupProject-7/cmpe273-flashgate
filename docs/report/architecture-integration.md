# Report sections: System Architecture and Integration (#41)

> **Owner:** Thanzeel. These are sections III and IV of the IEEE report (#78), written so they can be pasted into the
> IEEE conference template, in Overleaf or Word. Figure 1 is `figures/architecture.pdf` (LaTeX) or `figures/architecture.png` (Word).
> To change the figure, edit `figures/architecture.svg` and run `node docs/report/render-figures.mjs`.
> Citations `[n]` refer to the list at the end. Merge them into the report's single reference list and renumber.
> The same text in LaTeX, ready for the IEEEtran template, is in `architecture-integration.tex`.

## III. System Architecture

### A. Design goals

FlashGate sells a fixed number of seats to a crowd that arrives all at once. The architecture follows from four
requirements:

1. **No oversell.** The number of seats sold or held never exceeds capacity, under any concurrency or failure.
2. **Fairness.** Users are served in the order they arrived (first in, first out), across every replica of the front door.
3. **Protect the core.** The booking database sees only the load it can absorb. Everyone else waits in a cheap,
   horizontally scalable waiting room instead of retrying against it (the "thundering herd").
4. **Survive partial failure.** A crashed process, a lost message or a duplicated request must not lose a user's
   place, charge a user twice, or leave a booking stuck.

The system is eleven Node.js 22 services plus an NGINX edge proxy, Redis, Apache Kafka [3] and PostgreSQL. Each
service owns its data and talks to the others through contracts that were frozen in week 1 (`contracts/`): an
OpenAPI file per HTTP service, a JSON schema per Kafka topic, the database schema, the Redis key layout and the
admission-token format. Every service exposes `/healthz` and Prometheus metrics through one shared Express factory
(`packages/common`). Fig. 1 shows the three parts of the system: the waiting room, the synchronous booking path and
the asynchronous event path.

![Fig. 1. FlashGate architecture](figures/architecture.png)

*Fig. 1. FlashGate architecture. Lane A holds users in a FIFO line in Redis; admission lets them through at a rate
the database can take. Lane B reserves seats synchronously against PostgreSQL. Lane C carries every state change as
an event, through a transactional outbox and Kafka, to the payment saga, notifications and the read model.*

### B. Edge proxy

All client traffic enters through one NGINX proxy. On AWS, Caddy sits in front of it for TLS. The proxy serves the
built React app at `/` and routes by path: `/queue/*` to the three ingress replicas, `/bookings*` to the gateway and
`/events*` to the query service. Booking, inventory and the other internal services are not reachable from outside.
The ingress upstream uses `least_conn`, because Server-Sent Event (SSE) streams are long-lived and round robin would
pile them onto one replica. It marks a replica down after `max_fails=3` failures within `fail_timeout=2s`, and it
re-resolves replica names through Docker DNS, so it starts and keeps working with a replica stopped [8].
`POST /queue/join` is retried on another replica even though it is a POST (`proxy_next_upstream ... non_idempotent`).
This is safe only because join is idempotent (Section III-C).

### C. Waiting room: ingress and the global sequencer

The waiting room is the first line of defense, and it must be both scalable and strictly fair. Ingress replicas are
stateless; the line lives in Redis. Each event's keys share one hash tag, `{evt:<eventId>}`, so they live in the
same Redis Cluster slot and one Lua script can touch all of them atomically. Redis runs a script to completion before
it runs any other command [6]. A join is one script that, atomically:

1. returns the user's existing token if they already joined (`{evt:E}:user:<userId>`), which makes join idempotent;
2. otherwise `INCR`s the event's sequence counter `{evt:E}:seq`;
3. `ZADD`s a new opaque queue token to the sorted set `{evt:E}:queue` with the sequence number as its score;
4. records the token's owner, which admission needs later.

Because the sequencer and the queue are in one slot and every replica goes through the same script, any number of
ingress replicas produce a single global order. A user's position is `ZRANK + 1`. Clients follow their position over
SSE (`/queue/stream`), or by polling `/queue/status` if the stream drops. Any replica can answer for any token.

### D. Admission control and backpressure

The admission service moves users from the line to "admitted", oldest first. Each tick it reads the lowest scores
from `:queue` and signs an admission token for each user. Then one Lua script, for each user, does `ZREM` from
`:queue` and, only if that removed the user, `HSET` into `:admitted` and appends the token to `:admission-order`.
Redis Lua cannot compute an HMAC, so signing happens between the read and the script. The conditional `ZREM` makes
concurrent admitters safe: a racing admitter's `ZREM` returns 0 and its token is thrown away.

Two limits control the flow. A **token bucket** sets the admission rate. A **bounded in-flight count** caps how many
admitted users may be in checkout at once. Each admitted user holds a lease in `{evt:E}:leases`. The lease counts
against the cap (200 by default) until it expires or is released through `POST /admission/release`. The cap is
checked inside the Lua script, so even several admission replicas together never exceed it.

The rate adapts to the health of the system behind it (**backpressure**). Booking and inventory export
database-latency, error and in-flight metrics. Every 5 s admission queries Prometheus for four signals: the DB p95
latency, the DB error rate, the number of DB queries in flight and the booking 5xx ratio. Each signal scores from 1
(healthy) to 0 (overloaded) between an "ok" and a "bad" threshold. The worst score sets the factor *f*, and the
admission rate becomes *r = r<sub>min</sub> + (r<sub>base</sub> − r<sub>min</sub>) · f*. The rate falls at once when
a signal worsens and climbs back only in steps. If Prometheus is unreachable, admission keeps its last rate and never
raises it.

### E. Admission token and the gateway

The admission token is a JWT (HS256) [9] whose claims bind it to a user (`sub`) and an event (`eid`). It carries the
user's sequence number (`seq`), a unique id (`jti`) and a 300 s expiry. The gateway is the only way into booking. It
checks the token's signature and expiry, then that the token's user and event match the request. Last, it marks the
token used in Redis with `SET admission:used:<jti> <Idempotency-Key> NX`. A second reservation with a different
`Idempotency-Key` gets `409 token_already_used`. A retry with the same key passes through and gets the original
hold back. So an admission token buys exactly one reservation, but a lost response can still be retried safely.

### F. Booking and inventory: no oversell

Seats are rows in PostgreSQL, the single source of truth for inventory. Inventory takes a hold by locking free seat
rows with `SELECT ... FOR UPDATE SKIP LOCKED`. Concurrent requests skip each other's locked rows instead of waiting
on them or double-selling them. A hold is all or nothing: either every requested seat is held, or none is. Booking
derives the hold id from the user and the client's `Idempotency-Key`, and the event id from the hold. Inventory commits
the hold in its own transaction and booking then writes `booking-created`, so a retried reserve reaches the same hold and
writes at most one `booking-created`, even after a crash between the two steps. A hold not paid for by `expires_at` is
released by an expiry worker. Several replicas can run the worker, because it also claims rows with `SKIP LOCKED`.

### G. Events: transactional outbox, Kafka and idempotent consumers

A service never writes to its database and publishes to Kafka as two separate steps, because a crash between the two
would lose or invent an event. Instead it writes the event into an `outbox` table in the same transaction as the
state change (the transactional outbox pattern [2]). The outbox-publisher then sends the unpublished rows to Kafka.
Messages are keyed by hold id, so one booking's events stay in order within a partition. Delivery is at least once [7].
Every consumer is idempotent [5]: it records `(consumer, eventId)` in `processed_events` in the same transaction as
its side effect, so a redelivered message changes nothing. A handler that keeps failing is retried 5 times with
exponential backoff, and the message then goes to `<topic>.dlq`.

### H. Payment saga

Payment and seat confirmation cannot share one database transaction, so they are coordinated by an orchestrated saga
[1]. When a user pays, booking moves the hold to `PAYMENT_PENDING` and emits `payment-requested`. The saga charges
the (mock) payment service with an idempotency key derived from the hold. On `payment-succeeded` it confirms the
hold and emits `booking-confirmed`. On `payment-failed` it releases the hold, which is the compensating action.
All saga progress lives in `saga_state` rows, not in memory, and workers claim rows with a lease (`FOR UPDATE SKIP
LOCKED`). So several saga copies share the work, and a copy that dies mid-step hands its row to another.

A payment timeout is decided **cancel-first**: at the deadline the saga asks payment to cancel. If the charge had
already succeeded, the saga confirms instead of releasing, so a user is never charged for seats that were given away.
Seats are released only for a payment reason. If the saga, payment or inventory is down, the step is retried with
backoff, so our own outage never costs a user their seats.

### I. Read side (CQRS) and notifications

Listing pages and seat counts are read far more often than they change, so they are served from a separate read
model (CQRS [4]). The projector consumes `booking-created`, `booking-confirmed` and `inventory-released`. For each
one it recounts that event's seats by state in PostgreSQL, in total and per section, and writes the counts to
`{evt:E}:avail` in Redis in one command, so a repeated or out-of-order event cannot leave a wrong count
(Section V-D). The query service serves `/events` from that read model, so browsing never touches PostgreSQL. The read
model is eventually consistent, and it is never used to decide whether a seat can be sold. The notification service
sends one message per outcome, guaranteed by the primary key `(hold_id, kind)` on `notifications_sent`.

### J. Observability and deployment

Prometheus scrapes every service and replica every 5 s. Grafana dashboards show queue depth against the admission
rate and DB latency, an oversell counter computed in PostgreSQL, and saga outcomes. Prometheus evaluates 20 alert
rules; Alertmanager pages through PagerDuty when the host has a routing key, and an Active alerts row at the top of
the overview dashboard shows every pending or firing alert. Grafana reads PostgreSQL through
a role that may only `SELECT` four aggregate views, because a dashboard viewer can send any SQL that the datasource
role is allowed to run. Production runs the same Docker Compose stack on one AWS EC2 host (2 vCPU, 8 GB). The host
is created by a CloudFormation template, and Caddy serves it over HTTPS. GitHub Actions deploys `main` after CI
passes, using OIDC credentials and SSM, so the host opens no SSH port.

### K. Design trade-offs

- **One Redis slot per event** makes FIFO strict and simple, but one event's waiting room is limited to one Redis
  node's throughput. Different events spread across slots. We judged a single node enough for one sale (Redis
  executes on the order of 10<sup>5</sup> simple commands per second), and strict order was the requirement we could
  not give up.
- **At-least-once delivery plus idempotency**, rather than exactly-once messaging, keeps Kafka simple. The cost is
  that every consumer must deduplicate, which the shared consumer helper enforces.
- **One EC2 host** keeps the demo inside the AWS Free plan. Every component is stateless or behind a replicated
  store, so the same compose services can move to separate hosts without code changes. We did not test that
  configuration.

## IV. Integration

### A. Approach

The four slices were built in parallel against the frozen contracts, with stubs and fakes standing in for each
neighbour: a `signTestToken()` helper minted admission tokens before admission existed, and the saga's tests used a
fake inventory and payment. Integration then joined real services one pair at a time, in the order the data flows.
Each step had an executable check that runs under `docker compose`:

| Step | Joins | Check |
|---|---|---|
| I1 | ingress → admission → gateway → booking | `npm run check:booking`: a user joins through the proxy, is admitted, and reserves with the real token; a second reserve with the same token is rejected |
| I2 | reserve → outbox → Kafka → saga | `booking-created` reaches the saga; one saga row per hold |
| I3 | pay → payment → confirm or release; hold expiry | each test card ends in its expected state (`CONFIRMED`, `PAYMENT_FAILED`, `PAYMENT_TIMEOUT`); an abandoned hold expires and its seats return |
| I4 | events → projector → query → UI | availability in the UI follows bookings |
| X5 | whole path from the browser | join → admitted → reserve → pay → confirmed, in compose |

### B. Problems found during integration

Integration found problems that no single slice's tests could see:

- **The first end-to-end k6 run never confirmed a booking.** Both events were published, but no payment was made and
  the hold stayed `PAYMENT_PENDING` (the U8 report, Nov 20). The saga was not yet wired to the real events. After
  integration, the same run confirmed every purchase.
- **The in-flight cap stalled a load test.** With 200 virtual users and the 200-lease cap, only 99 users were
  confirmed. Users who had finished checkout still held their leases, so admission stopped. The load test now calls
  `POST /admission/release` after a confirmation. The production fix followed: the
  saga now releases the lease when a booking is confirmed or released (Section V-A).
- **Topics with one partition left one saga copy idle.** With the default single partition, Kafka gave all events to
  one consumer and the second saga copy only stood by. Creating topics with 3 partitions let both copies work. Order
  per booking is unaffected, because messages are keyed by hold id.
- **A crash of an ingress replica produced a few 502s.** In the D1 drill (Section IV-C), joins that were waiting to
  connect to the dead replica's address could get `502 no live upstreams` while NGINX re-resolved the upstream. The
  browser now retries a join on 502, 503 or 504. Because join is idempotent, the retry keeps the user's place.

### C. Verifying the integrated system

We verified the integrated system with one load test and three failure drills. Each drill is a script in `drills/`
that ends in PASS or FAIL.

**Load (U8).** 5,000 k6 virtual users each ran the whole flow (join, admission, reserve, pay, confirm) against
10,000 seats. All 5,000 purchases were confirmed, with 0 failed requests out of 1,267,013. The reserve p95 was
35.8 ms and the overall HTTP p95 was 50.6 ms. Admission held the configured 10 users/s throughout. After the run, no
seat was oversold, and the admission order matched the join order for all 7,001 recorded admissions.

**D1, kill an ingress replica mid-sale.** 2,000 users joined at 100 joins/s and waited on SSE. Eight seconds in, we
ran `docker kill` on one of the three ingress replicas. In 3 of 3 runs:

- every user was in line exactly once, with sequence numbers 1 to 2,000 and no gaps;
- there were 0 FIFO violations: every user who finished joining before another was ahead of them;
- each of the 249 to 256 SSE streams cut by the crash resumed with the same token on another replica;
- no user was reported expired, and no user's position went up;
- admission admitted in exact sequence order;
- `check:fifo` passed on the two surviving replicas, and again on all three after the restart.

**D2, kill the saga and notification mid-flow.** During 40 bookings we sent 13 `kill -9` signals to the two saga
copies and the notification service, at one point killing both saga copies at once. Then we reset the consumer
groups to the earliest offset, so every message was delivered again. Every booking still ended `CONFIRMED` or
`RELEASED`. No hold was charged twice, and every user got exactly one message. The replay left the database
unchanged, with 735 saga and 485 notification duplicates skipped.

**D3, duplicate payments.** A double-clicked Pay (10 identical requests), 10 concurrent charges from the saga, a
resent payment event and a payment service killed mid-charge each produced exactly 1 charge, 1 confirmation and 1
message.

## References (for these sections)

[1] H. Garcia-Molina and K. Salem, "Sagas," in *Proc. ACM SIGMOD Int. Conf. Management of Data*, 1987, pp. 249–259.

[2] C. Richardson, *Microservices Patterns*. Shelter Island, NY, USA: Manning, 2018.

[3] J. Kreps, N. Narkhede, and J. Rao, "Kafka: A distributed messaging system for log processing," in *Proc. NetDB Workshop*, 2011.

[4] M. Fowler, "CQRS," martinfowler.com, Jul. 2011. [Online]. Available: https://martinfowler.com/bliki/CQRS.html

[5] G. Hohpe and B. Woolf, *Enterprise Integration Patterns*. Boston, MA, USA: Addison-Wesley, 2003.

[6] Redis Ltd., "Scripting with Lua," Redis documentation. [Online]. Available: https://redis.io/docs/latest/develop/programmability/eval-intro/

[7] M. Kleppmann, *Designing Data-Intensive Applications*. Sebastopol, CA, USA: O'Reilly, 2017.

[8] F5, Inc., "Module ngx_http_upstream_module," NGINX documentation. [Online]. Available: https://nginx.org/en/docs/http/ngx_http_upstream_module.html

[9] M. Jones, J. Bradley, and N. Sakimura, "JSON Web Token (JWT)," IETF RFC 7519, May 2015.
