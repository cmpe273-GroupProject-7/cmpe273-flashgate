# Admission token (v1, frozen)

Issued by **admission**, verified by **gateway**. Proves a user reached the front of the waiting room.

- Format: JWT, `HS256`, secret from env `ADMISSION_SECRET` (shared; rotate by deploying a new value to both).
- Header: `Authorization: Bearer <token>` on `POST /bookings/reserve`.

| Claim | Meaning |
|---|---|
| `iss` | `flashgate-admission` |
| `sub` | userId the token is bound to (gateway rejects if the request's user differs). With sign-in (`session.md`, #77) the request's user is the signed-in user, so a token only works for the person who waited in line |
| `eid` | eventId the token is valid for |
| `qt` | the opaque queue token the user held in the waiting room |
| `seq` | the user's global sequence number (useful for FIFO verification in tests) |
| `jti` | unique id; used for replay protection |
| `iat` / `exp` | issued/expiry (TTL `ADMISSION_TOKEN_TTL_SECONDS`, default 300s) |

## Single-use rule
Gateway consumes the token on the **first** reserve call: `SET admission:used:<jti> <Idempotency-Key> NX EX <remaining ttl>`
(one Lua script). If `SET` returns nil and the stored key is a different `Idempotency-Key` -> `409 token_already_used`.
A retried reserve with the *same* `Idempotency-Key` is forwarded and returns the original hold instead of failing
(the booking service replays the stored response), so client retries are safe. Storing the key rather than `1` is
what lets the gateway tell a retry from a second reservation. Payment calls after reserve use the `holdId`, not the admission token.

## Errors from gateway
`401 invalid_token` (bad signature / malformed) · `401 token_expired` · `403 wrong_user_or_event` · `409 token_already_used`
