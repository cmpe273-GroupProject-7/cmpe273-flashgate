# gateway

- **Owner:** Juilee
- **Port:** 3003
- **Responsibility:** Protected booking gateway: verify admission token signature, expiry, replay (Redis) and user binding before proxying to booking; passwordless sign-in (#77)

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

## Sign-in (#77)
No passwords anywhere: the user proves they own an email address with a one-time code
(`contracts/openapi/auth.yaml`, `contracts/session.md`). The edge proxy sends `/auth/*` here.

| Endpoint | What it does |
|---|---|
| `POST /auth/code {email}` | emails a 6-digit code (`crypto.randomInt`); Redis keeps only its HMAC, for 10 min. One Lua script applies the limits: 1 code per email per 30 s, 5 per hour, 20 requests per client IP per 10 min (`429 rate_limited` + `Retry-After`) |
| `POST /auth/verify {email, code}` | compares and burns the code in one Lua script: it works once, and the 5th wrong try burns it (`429 too_many_attempts`). Wrong, expired and used codes all get `401 invalid_code`. Success sets the `fg_session` cookie |
| `GET /auth/me` | `{ userId, email }`, or `401 not_signed_in` |
| `POST /auth/logout` | clears the cookie |

The session is an HS256 JWT (`iss` `flashgate-auth`, so an admission token never passes as one) in an `HttpOnly`,
`SameSite=Lax` cookie, plus `Secure` on HTTPS. The user id is `u_` + a SHA-256 of the email, the same on every
sign-in. With a session, reserve uses the session's user, so an admission token copied from someone else gets `403`,
and the user goes to booking as `X-User-Id`, which makes pay and status answer only the hold's owner. With
`AUTH_REQUIRED=true` every `/bookings` call needs a session (`401 sign_in_required`, before the token is touched).
Only JSON bodies are read, so another site cannot post a form here. `req.ip` trusts only private proxy hops, so a
faked `X-Forwarded-For` does not get around the IP limit. No Redis key or log line contains an address.

```bash
curl -s -XPOST localhost:8080/auth/code -H 'Content-Type: application/json' -d '{"email":"me@example.com"}'
# no SMTP_URL: the code is in `docker compose logs gateway` (or in the response with AUTH_DEV_CODES=true)
curl -si -XPOST localhost:8080/auth/verify -H 'Content-Type: application/json' -d '{"email":"me@example.com","code":"123456"}'
```

`npm run check:signin` (stack started with `AUTH_DEV_CODES=true`) runs it end to end through the proxy: sign in,
join, get admitted, reserve, and another signed-in user can neither use the token (`403`) nor see the hold (`404`).

Tickets (#145): `GET /bookings/{holdId}/tickets` always needs a session, even without `AUTH_REQUIRED`
(`401 sign_in_required`), and goes to booking with the session's `X-User-Id`, `Cache-Control: no-store`.
`POST /bookings/check-in` needs no session: the door scanner's `X-Door-Key` is passed to booking, which checks it.
`GET /bookings/tickets` (my tickets, bought or received; booking's `GET /tickets`) and
`POST /bookings/tickets/{ticketId}/transfer` `{ toEmail, priceCents? }` always need a session. For a transfer the
gateway checks the email, turns it into that person's user id (`userIdForEmail`, the id they get when they sign in
with it), refuses your own (`422 same_owner`), and sends booking only `{ toUserId, priceCents }`: the address goes no
further. Both routes are registered before `GET /bookings/{holdId}`, which would otherwise take `tickets` for a hold id.

## Metrics
`gateway_admission_checks_total{outcome}`: `admitted`, `retry`, `invalid_token`, `token_expired`, `bad_request`,
`wrong_user_or_event`, `token_already_used`, `sign_in_required`. `gateway_upstream_errors_total{reason}`:
`unavailable`, `timeout`. `gateway_auth_requests_total{step,outcome}`: `code`/`verify` by `sent`, `signed_in`,
`rate_limited`, `invalid_code`, `too_many_attempts`, `bad_request`, `mail_unavailable`.

The FlashGate overview dashboard charts the first two on its **Booking path** row (token checks / s by outcome,
gateway -> booking failures / s). `GatewayUpstreamErrors` and `AdmissionTokensRejected` (most token checks failing,
usually an `ADMISSION_SECRET` mismatch) page; `docs/runbooks/booking-path.md` says what to check for each.

Env: `PORT` (3003), `REDIS_URL`, `ADMISSION_SECRET` (required, same as admission), `BOOKING_URL`
(`http://localhost:3004`; compose sets `http://booking:3004`), `BOOKING_TIMEOUT_MS` (5000).
Sign-in: `SESSION_SECRET` (same as ingress; generated on the AWS host), `SESSION_TTL_SECONDS` (43200),
`AUTH_REQUIRED` (false), `COOKIE_SECURE` (false; true on AWS), `SMTP_URL` (unset: codes are logged, for local
use only), `MAIL_FROM`, `AUTH_DEV_CODES` (false; true returns the code in the response, never on AWS).

## Run / test
```bash
npm run infra:up
ADMISSION_SECRET=dev-only-change-me npm run dev -w @flashgate/gateway
npm test -w @flashgate/gateway   # needs Redis (skips if unreachable); booking and the mailer are stubs here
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
- [x] Metrics & dashboard panel: token checks and booking failures on the overview's Booking path row, with alerts and a runbook
- [x] Passwordless sign-in: emailed code, session cookie, bookings bound to the signed-in user (#77)
