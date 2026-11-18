# gateway

- **Owner:** Juilee
- **Port:** 3003
- **Responsibility:** Protected booking gateway: verify admission token signature, expiry, replay (Redis) and user binding before proxying to booking

## How it works
The edge proxy sends every `/bookings*` request here; booking itself is not reachable from outside.

`POST /bookings/reserve` needs `Authorization: Bearer <admission token>` and `Idempotency-Key`
(`contracts/admission-token.md`). Checks run in this order:

| # | Check | Failure |
|---|---|---|
| 1 | signature, issuer, expiry (`verifyAdmissionToken` from `@flashgate/common`) | `401 invalid_token` / `401 token_expired` |
| 2 | `Idempotency-Key` present; body `{ eventId, userId, quantity 1-4 }` | `400 bad_request` |
| 3 | token `sub` / `eid` equal body `userId` / `eventId` | `403 wrong_user_or_event` |
| 4 | single use: one Lua script `SET admission:used:<jti> <Idempotency-Key> NX EX <remaining ttl>` | `409 token_already_used` |

Steps 2 and 3 come before 4, so a malformed or mismatched request never burns the real user's token. Step 4 stores
the `Idempotency-Key` that consumed the token: a retry with the **same** key is forwarded again (booking replays the
original hold, so a lost response is safe to retry); any other key gets `409`. 50 concurrent reserves with one
token reach booking exactly once (`test/app.test.js`).

Then the request goes to booking (`BOOKING_URL`) with `Idempotency-Key`, `X-Admission-Jti` and `X-Admission-Seq`
(the waiting-room sequence, so booking can record admission order for the FIFO check). The admission token itself
is not forwarded. `POST /bookings/{holdId}/pay` and `GET /bookings/{holdId}` are passed through as-is.
Booking unreachable -> `502 booking_unavailable`; slower than `BOOKING_TIMEOUT_MS` -> `504 booking_timeout`.

```bash
TOKEN=$(node -e "import('@flashgate/common').then(c => console.log(c.signTestToken({ userId: 'u1' })))")
curl -s -XPOST localhost:3003/bookings/reserve -H "Authorization: Bearer $TOKEN" -H 'Idempotency-Key: k1' \
  -H 'Content-Type: application/json' -d '{"eventId":"evt-demo-1","userId":"u1","quantity":1}'
```

## Metrics
`gateway_admission_checks_total{outcome}`: `admitted`, `retry`, `invalid_token`, `token_expired`, `bad_request`,
`wrong_user_or_event`, `token_already_used`. `gateway_upstream_errors_total{reason}`: `unavailable`, `timeout`.

Env: `PORT` (3003), `REDIS_URL`, `ADMISSION_SECRET` (required, same as admission), `BOOKING_URL`
(`http://localhost:3004`; compose sets `http://booking:3004`), `BOOKING_TIMEOUT_MS` (5000).

## Run / test
```bash
npm run infra:up
ADMISSION_SECRET=dev-only-change-me npm run dev -w @flashgate/gateway
npm test -w @flashgate/gateway   # needs Redis (skips if unreachable); booking is a stub here
```

**Integration (I1):** `npm run check:booking` runs the real chain under `npm run up`: a user joins through the
proxy, admission admits them, and the token admission signed reserves a seat through the gateway, booking and
inventory. It also checks the same-key retry, a second reservation (`409`), another user (`403`) and a tampered
token (`401`). `PAY=1` also starts payment.

## Status
- [x] Skeleton running
- [x] Core logic: signature, expiry, user/event binding, single use, proxy to booking (J2)
- [x] Tests: every contract error code, same-key retry, 50-way race on one token, upstream down/slow, metrics
- [x] Integration with real admission tokens + booking, checked in compose (I1)
- [ ] Metrics & dashboard panel
