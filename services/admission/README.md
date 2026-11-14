# admission

- **Owner:** Thanzeel
- **Port:** 3002
- **Responsibility:** Admission controller: pick oldest-first batches, adaptive token-bucket limiter with bounded in-flight, issue signed expiring single-use admission tokens

## How it works
**Adaptive rate (T4).** Every `ADMIT_TICK_MS` the controller asks a *feedback source* for a factor in [0, 1] and sets
`rate = ADMIT_MIN_RATE + (ADMIT_RATE - ADMIT_MIN_RATE) x factor`. The source is static for now
(`ADMIT_FEEDBACK_FACTOR`, default 1); T7 swaps in one that reads booking/inventory metrics from Prometheus
(`contracts/metrics.md`). If the source throws, the rate stays where it was; it never jumps back to full speed.

**Token bucket.** Each event has a bucket that gains `rate x elapsed` tokens per tick, capped at `ADMIT_BURST`
(default = `ADMIT_RATE`, i.e. one second's worth). A tick admits `min(floor(tokens), ADMIT_MAX_BATCH, free in-flight slots)`
users and spends one token per user actually admitted. So an idle hour is at most one burst, not a stampede.

**Bounded in-flight.** Every admitted user holds a lease in `{evt:E}:leases` (sorted set, queue token -> lease expiry
in ms) until checkout finishes or `ADMIT_LEASE_SECONDS` (600) pass. No more than `ADMIT_MAX_INFLIGHT` (200; 0 = no cap)
users hold a lease at once. The count is mirrored to `{evt:E}:inflight` and the `admission_inflight` gauge.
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
ceiling), `ADMIT_MIN_RATE` (1), `ADMIT_BURST` (= `ADMIT_RATE`), `ADMIT_MAX_INFLIGHT` (200), `ADMIT_LEASE_SECONDS` (600),
`ADMIT_FEEDBACK_FACTOR` (1), `ADMIT_MAX_BATCH` (500), `ADMIT_TICK_MS` (200), `ADMISSION_EVENTS`.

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
- [ ] Backpressure from booking/inventory metrics (T7)
- [x] Metrics & dashboard panels: admit rate, admitted/s, in-flight (FlashGate overview, T5)
