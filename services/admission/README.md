# admission

- **Owner:** Thanzeel
- **Port:** 3002
- **Responsibility:** Admission controller: pick oldest-first batches, adaptive token-bucket limiter with bounded in-flight, issue signed expiring single-use admission tokens

## How it works
Every `ADMIT_TICK_MS` the controller gives each event `ADMIT_RATE x elapsed` credit and admits `floor(credit)` of the
oldest waiting users. For a batch it reads the lowest scores from `{evt:E}:queue` and their userIds from `:owners`,
signs one admission JWT per user (`contracts/admission-token.md`, via `signAdmissionToken` in `@flashgate/common`),
then runs one Lua script that does `ZREM :queue` + `HSET :admitted` per user, the `HSET` only if the `ZREM` won.
So a user is never missing from both (ingress would say `EXPIRED`), and two admission replicas racing on the same
batch never admit anyone twice. Credit is not banked while a queue is empty, so an idle minute is not a burst.
Each tick also writes `{evt:E}:admit_rate`, which ingress uses for `estimatedWaitSeconds`.

Events come from `ADMISSION_EVENTS` (comma list) or, if unset, are discovered by scanning for `{evt:*}:queue` every 5s.

Metrics (`contracts/metrics.md`): `admission_rate{event}`, `admission_admitted_total{event}`, `admission_inflight{event}`
(reads `:inflight`, always 0 until T4). `GET /admission/status` returns the current rate and known events.

Env: `PORT`, `REDIS_URL`, `ADMISSION_SECRET` (required), `ADMISSION_TOKEN_TTL_SECONDS` (300), `ADMIT_RATE` (10 users/s),
`ADMIT_MAX_BATCH` (500), `ADMIT_TICK_MS` (200), `ADMISSION_EVENTS`.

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
- [ ] Token bucket + bounded in-flight (T4)
- [ ] Backpressure from booking/inventory metrics (T7)
- [ ] Metrics & dashboard panel
