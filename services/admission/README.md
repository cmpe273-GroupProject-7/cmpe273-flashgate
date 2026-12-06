# admission

- **Owner:** Thanzeel
- **Port:** 3002
- **Responsibility:** Admission controller: pick oldest-first batches, adaptive token-bucket limiter with bounded in-flight, issue signed expiring single-use admission tokens

## How it works
**Adaptive rate (T4).** Every `ADMIT_TICK_MS` the controller asks a *feedback source* for a factor in [0, 1] and sets
`rate = ADMIT_MIN_RATE + (ADMIT_RATE - ADMIT_MIN_RATE) x factor`. If the source throws, the rate stays where it was; it
never jumps back to full speed. Without `PROMETHEUS_URL` the factor is static (`ADMIT_FEEDBACK_FACTOR`, default 1).

**Backpressure from real metrics (T7).** With `PROMETHEUS_URL` set (compose sets it), `PrometheusFeedback` runs the four
PromQL queries from `contracts/metrics.md` every `BACKPRESSURE_POLL_SECONDS` (5): booking/inventory DB p95 latency, DB
error rate, DB in-flight queries and the booking 5xx ratio. Each signal scores 1 at or below its *ok* threshold, 0 at or
above its *bad* threshold, linear in between, and the **worst** signal is the target factor. Between polls the cached
factor is used, so only one tick per poll waits on Prometheus, for at most 2 s (then it counts as down).

| Signal | ok | bad | Env overrides |
|---|---|---|---|
| DB p95 latency (s) | 0.1 | 0.5 | `BACKPRESSURE_P95_OK_SECONDS`, `BACKPRESSURE_P95_BAD_SECONDS` |
| DB errors (/s) | 0.1 | 2 | `BACKPRESSURE_ERRORS_OK`, `BACKPRESSURE_ERRORS_BAD` |
| DB in-flight queries | 10 | 40 | `BACKPRESSURE_INFLIGHT_OK`, `BACKPRESSURE_INFLIGHT_BAD` (pool is 10 per service) |
| Booking 5xx ratio | 0.01 | 0.1 | `BACKPRESSURE_5XX_OK`, `BACKPRESSURE_5XX_BAD` |

*Fast down, slow up:* a worse target applies at once; a better one is approached by at most `BACKPRESSURE_RECOVERY_STEP`
(0.2) per poll, so the extra load let in on recovery can't make the rate flap. *Missing data never speeds it up:* if
Prometheus is down or a query errors, the poll throws and the rate is kept; a query with no series or NaN (no traffic in
the 30s window) keeps that signal's last score, which starts at 1, so an idle system admits at the base rate.
`GET /admission/status` shows the factor and each reading under `feedback`.

Checked against a real Prometheus (v2.53, 1s scrape) with two fake services exporting `createDbMetrics`: injecting
400 ms DB latency took the factor from 1 to 0.03 within one poll and to 0 after the next; after the latency was removed
it stayed at 0 until the 30s `rate()` window drained (~25 s), then climbed 0.22 -> 0.62 -> 1.

**Token bucket.** Each event has a bucket that gains `rate x elapsed` tokens per tick, capped at `ADMIT_BURST`
(default = `ADMIT_RATE`, i.e. one second's worth). A tick admits `min(floor(tokens), ADMIT_MAX_BATCH, free in-flight slots)`
users and spends one token per user actually admitted. So an idle hour is at most one burst, not a stampede.

**Bounded in-flight.** Every admitted user holds a lease in `{evt:E}:leases` (sorted set, queue token -> lease expiry
in ms) until checkout finishes or `ADMIT_LEASE_SECONDS` pass (default: the admission token's lifetime,
`ADMISSION_TOKEN_TTL_SECONDS`, 300 s; after that the user can no longer reserve, so a longer lease only keeps others out). No more than `ADMIT_MAX_INFLIGHT` (200; 0 = no cap)
users hold a lease at once. An event with nobody waiting and no lease held is dropped from the admission loop (it
comes back at the next discovery when someone joins), so finished, sold-out or junk events cost nothing per tick. The count is mirrored to `{evt:E}:inflight` and the `admission_inflight` gauge.
`POST /admission/release {eventId, queueToken}` ends a lease early (take both from the token's `eid` and `qt`
claims once a booking is confirmed or its hold released). It is internal: the edge proxy does not route it.

**Admitting a batch.** The controller reads the lowest scores from `{evt:E}:queue` and their userIds from `:owners`,
signs one admission JWT per user (`contracts/admission-token.md`, via `signAdmissionToken` in `@flashgate/common`),
then runs one Lua script that first expires old leases and then, per user, does `ZREM :queue` + `HSET :admitted` +
`ZADD :leases`, the writes only if the `ZREM` won and only while in-flight is under the cap. So a user is never missing
from both (ingress would say `EXPIRED`), two admission replicas racing on the same batch never admit anyone twice, and
together they never exceed the in-flight cap. Each tick also writes `{evt:E}:admit_rate`, which ingress uses for
`estimatedWaitSeconds`.

Events come from `ADMISSION_EVENTS` (comma list) or, if unset, are discovered by scanning for `{evt:*}:queue` every 5s.

Metrics (`contracts/metrics.md`): `admission_rate{event}`, `admission_admitted_total{event}`, `admission_inflight{event}`.
`GET /admission/status` returns the current and base rate, burst, in-flight cap and known events.

Env: `PORT`, `REDIS_URL`, `ADMISSION_SECRET` (required), `ADMISSION_TOKEN_TTL_SECONDS` (300), `ADMIT_RATE` (10 users/s, the
ceiling), `ADMIT_MIN_RATE` (1), `ADMIT_BURST` (= `ADMIT_RATE`), `ADMIT_MAX_INFLIGHT` (200), `ADMIT_LEASE_SECONDS` (= `ADMISSION_TOKEN_TTL_SECONDS`),
`ADMIT_FEEDBACK_FACTOR` (1), `ADMIT_MAX_BATCH` (500), `ADMIT_TICK_MS` (200), `ADMISSION_EVENTS`, `PROMETHEUS_URL` (unset =
static factor), `BACKPRESSURE_POLL_SECONDS` (5), `BACKPRESSURE_RECOVERY_STEP` (0.2) and the thresholds above.

## Test tokens without the waiting room
```js
import { signTestToken, verifyAdmissionToken } from '@flashgate/common';
const token = signTestToken({ userId: 'u1', eventId: 'evt-demo-1' }); // uses ADMISSION_SECRET like compose
```
`verifyAdmissionToken(token, { secret })` checks signature, issuer and expiry and throws `TokenError` with
`code` `invalid_token` or `token_expired`; gateway adds the user/event binding and the single-use check.

## Run / test
```bash
npm run infra:up
ADMISSION_SECRET=dev-only-change-me npm run dev -w @flashgate/admission
npm test -w @flashgate/admission   # needs Redis; tests skip if unreachable
```

## Status
- [x] Skeleton running
- [x] Core logic: oldest-first batches, signed tokens, fixed rate (T1)
- [x] Tests: FIFO order, fixed rate, no double-admit with 5 concurrent admitters, metrics
- [x] Token bucket + bounded in-flight, rate driven by a feedback input (T4)
- [x] Tests: burst cap, feedback -> rate, in-flight cap across 5 concurrent admitters, lease expiry and release
- [x] Backpressure from booking/inventory metrics via Prometheus (T7)
- [x] Tests: contract PromQL, worst signal wins, fast down / slow up, Prometheus down or no data never speeds up, injected latency lowers `admission_rate`
- [x] Metrics & dashboard panels: admit rate, admitted/s, in-flight (FlashGate overview, T5)
