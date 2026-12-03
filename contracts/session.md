# Session (passwordless sign-in, #77)

Issued by **gateway** (`POST /auth/verify`, see `openapi/auth.yaml`), checked by **gateway** (`/bookings*`) and
**ingress** (`POST /queue/join`). It proves who the user is. No password is stored anywhere: the user proves they
own an email address with a one-time code.

- Format: JWT, `HS256`, secret from env `SESSION_SECRET` (shared by gateway and ingress; generated on the host in
  production, like `ADMISSION_SECRET`).
- Transport: cookie `fg_session`, `HttpOnly`, `SameSite=Lax`, `Path=/`, plus `Secure` when `COOKIE_SECURE=true`
  (HTTPS). The proxy serves the UI and the APIs from one origin, so the browser sends it on every API call.
  `SameSite=Lax` keeps it off cross-site POSTs (CSRF).

| Claim | Meaning |
|---|---|
| `iss` | `flashgate-auth` (so an admission token is never accepted as a session, and the other way round) |
| `sub` | the user id (below) |
| `email` | the address the code was sent to, lowercased |
| `iat` / `exp` | issued/expiry (TTL `SESSION_TTL_SECONDS`, default 43200 = 12 h) |

**User id:** `u_` + the first 22 characters of base64url(SHA-256(lowercased, trimmed email)). It is the same every
time the user signs in, matches the `userId` pattern `^[A-Za-z0-9_.@-]{1,64}$`, and does not reveal the address.

**Stateless:** logout clears the cookie; a copied token stays valid until `exp`.

## Who checks it

| Endpoint | `AUTH_REQUIRED=true` | `AUTH_REQUIRED=false` (default, so k6, drills and checks keep working) |
|---|---|---|
| ingress `POST /queue/join` | `401 sign_in_required` without a session; `userId` comes from the session, the body's is ignored | the session's user when there is one, else the body's `userId` |
| gateway `POST /bookings/reserve` | `401 sign_in_required` without a session; the admission token's `sub` must be the session user (`403 wrong_user_or_event`) | the session's user when there is one, else the body's `userId` |
| gateway `POST /bookings/{holdId}/pay`, `GET /bookings/{holdId}` | `401 sign_in_required` without a session; booking only serves the hold's owner (`404` otherwise) | owner check only when there is a session |

The gateway passes the session user to booking as `X-User-Id`. Booking trusts it because only the gateway reaches booking.
