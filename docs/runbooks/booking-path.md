# Runbook: booking path alerts

What to do when an alert on the reserve/pay path fires (rules in `infra/prometheus/alerts.yml`; they page
PagerDuty once the `infra/pagerduty` override is on, see `infra/pagerduty/README.md`). The path is proxy -> **gateway** (admission token check) -> **booking**
-> **inventory** -> Postgres. Owner: Juilee (gateway, booking, inventory, `contracts/db`).

**Where to run things**

- Local: `docker compose -f infra/docker-compose.yml <ps|logs|exec> ...` from the repo root.
- AWS: `aws ssm start-session --target <InstanceId>`, then `sudo -i; cd /opt/flashgate/current` and
  `docker compose -p flashgate <ps|logs|exec> ...` (see `infra/aws/README.md`).

Below, `dc` stands for whichever of the two you are using. Grafana: **FlashGate overview** (HTTP 5xx ratio, the
Backpressure inputs row, the Booking path row) and **FlashGate sale** (Admit rate vs booking 5xx ratio, Oversold
seats).

---

## BookingHighErrorRate

**Means:** over 5% of booking requests returned 5xx for 2 minutes. Admitted users see errors at reserve or pay.
Admission is already slowing the queue down (the booking 5xx ratio is a backpressure input, `contracts/metrics.md`).

**Check, in order**

1. Which error? `dc exec booking wget -qO- localhost:3004/metrics | grep booking_requests_total`
   - `inventory_unavailable` growing: booking cannot reach inventory (503, safe to retry). Go to step 2.
   - `error` growing: an unhandled exception (500). `dc logs --tail 200 booking | grep unhandled`.
2. Inventory up? `dc ps inventory`, `dc logs --tail 100 inventory`. Restart it if it is crash-looping:
   `dc up -d inventory`. Holds are all or nothing, so nothing is half-done.
3. Postgres? `dc exec postgres pg_isready -U flashgate`. If the DB alerts are firing too, follow
   [DatabaseSlow](#databaseslow) / [DatabaseErrors](#databaseerrors).

**Safe to know:** a reserve retried with the same `Idempotency-Key` returns the same hold (the hold id is derived
from user + key), so clients retrying through the outage never get two holds or two `booking-created` events.

## GatewayUpstreamErrors

**Means:** the gateway could not get an answer from booking more than once a second for 2 minutes. Users get
`502 booking_unavailable` or `504 booking_timeout`.

**Check, in order**

1. Which reason? `dc exec gateway wget -qO- localhost:3003/metrics | grep gateway_upstream_errors_total`
2. `unavailable`: booking is down or restarting. `dc ps booking`, `dc logs --tail 100 booking`, then
   `dc up -d booking`. Its `/healthz` should answer: `dc exec booking wget -qO- localhost:3004/healthz`.
3. `timeout`: booking answers slower than `BOOKING_TIMEOUT_MS` (5 s). That is almost always the database: see
   [DatabaseSlow](#databaseslow).

**Safe to know:** a reserve that timed out may still have created the hold. The client's retry with the same
`Idempotency-Key` gets that hold back, and the admission token accepts the same key again (`contracts/admission-token.md`).

## AdmissionTokensRejected

**Means:** over half of the reserve token checks fail with `invalid_token` or `token_expired`. Users waited in
line, were admitted, and are now refused at reserve. The gateway answers 401, so the 5xx alerts stay quiet.

**Check, in order**

1. Same secret on both sides? Compare hashes, never print the secret itself:
   ```bash
   dc exec admission sh -c 'printf %s "$ADMISSION_SECRET" | sha256sum'
   dc exec gateway   sh -c 'printf %s "$ADMISSION_SECRET" | sha256sum'
   ```
   Different: recreate both from the same environment. Locally `dc up -d admission gateway`; on AWS the secret
   lives in `/opt/flashgate/shared/.env`, so `docker compose -p flashgate up -d admission gateway` from
   `/opt/flashgate/current` (or redeploy). Tokens signed with the old secret stay invalid; those users re-join and
   get a new token once theirs has expired (issue #92).
2. Mostly `token_expired` instead? Users take longer than `ADMISSION_TOKEN_TTL_SECONDS` (default 300) to get from
   admission to reserve, e.g. because booking is slow. Fix the slowness first; raise the TTL only if checkout
   really needs longer.
3. Neither: someone is sending forged tokens. They are refused and cost nothing; the rule needs some real traffic
   to fire, so check `dc logs proxy` for the source.

## DatabaseSlow

**Means:** booking/inventory query p95 is over 0.5 s for 2 minutes. Admission has already lowered the admit rate
(DB p95 is one of its backpressure inputs), so the queue moves slower but nothing oversells.

**Check, in order**

1. What is Postgres doing?
   ```bash
   dc exec postgres psql -U flashgate -d flashgate -c "SELECT state, wait_event_type, count(*) FROM pg_stat_activity GROUP BY 1, 2 ORDER BY 3 DESC;"
   dc exec postgres psql -U flashgate -d flashgate -c "SELECT pid, now() - query_start AS running, left(query, 80) FROM pg_stat_activity WHERE state <> 'idle' ORDER BY 2 DESC LIMIT 5;"
   ```
   Many `Lock` waits: hot rows. Holds use `FOR UPDATE SKIP LOCKED`, so inventory itself should not queue; look
   for a manual query or migration holding a lock.
2. Which operation? Grafana -> DB p95 latency, or `db_query_duration_seconds` by `operation` on `/metrics`.
3. The host: `docker stats --no-stream`. On AWS a bigger instance type is a stop/start away (`infra/aws/README.md`).

## DatabaseErrors

**Means:** booking/inventory database calls fail more than 0.5 times a second for 2 minutes. Admission throttles
while it lasts.

**Check, in order**

1. Which operation and why? `dc logs --tail 200 booking inventory | grep unhandled`. Those lines carry the error
   `message` and the Postgres `code`:
   - `40P01` deadlock: the transaction rolled back and the user got a 500; their retry with the same key is safe.
     A steady stream means two code paths lock rows in a different order: look at what was deployed last.
   - `timeout exceeded when trying to connect`: every connection in the pool (`PG_POOL_MAX`, default 10 per
     replica) stayed busy for `PG_CONNECT_TIMEOUT_MS` (5 s). Queries are slow: see [DatabaseSlow](#databaseslow).
   - `53300` too many connections: replicas x `PG_POOL_MAX` is above Postgres' `max_connections`.
   - `ECONNREFUSED`: Postgres is down. `dc ps postgres`, `dc up -d postgres`. On AWS its data is in the
     `pgdata` volume and survives a restart.
2. Afterwards, check the sale dashboard's Oversold seats panel stays at 0. Every write is transactional, so it should.
