# Redis keys (v1, frozen)

Cluster-safe: keys for one event share the hash tag `{evt:<eventId>}` so Lua scripts can touch them together.

| Key | Type | Owner | Purpose |
|---|---|---|---|
| `{evt:<eid>}:seq` | string (int) | ingress | atomic global sequencer (`INCR` inside Lua) |
| `{evt:<eid>}:queue` | sorted set | ingress/admission | member = queue token, score = sequence number (FIFO) |
| `{evt:<eid>}:user:<uid>` | string, TTL 6h | ingress | user's queue token (one place in line per user; makes join idempotent) |
| `{evt:<eid>}:owners` | hash | ingress (write), admission (read + delete) | queue token -> userId, written at join; admission needs it for the token's `sub` and removes the entry when it admits (added after v1, additive) |
| `{evt:<eid>}:admitted` | hash | admission | **queue token -> admission token (JWT)**. Admission removes the token from `:queue` and writes it here in one step; ingress reads it to report `ADMITTED` |
| `{evt:<eid>}:admission-order` | list | admission | Queue tokens appended in actual successful admission order, atomically with moving users from the queue to admitted; used for post-load-test FIFO verification |
| `{evt:<eid>}:admit_rate` | string (number) | admission | current admission rate in users/second; ingress uses it for `estimatedWaitSeconds` (falls back to `DEFAULT_ADMIT_RATE`) |
| `{evt:<eid>}:inflight` | string (int) | admission | current bounded in-flight count (mirror of `ZCARD :leases` after expiry) |
| `{evt:<eid>}:leases` | sorted set | admission | member = queue token of an admitted user, score = lease expiry (ms). Counts toward the in-flight cap until it expires or is released via `POST /admission/release` (added in T4, additive) |
| `admission:used:<jti>` | string, TTL | gateway | replay protection; value = the `Idempotency-Key` that consumed the token, TTL = the token's remaining lifetime. Ingress reads it on re-join: a used pass sends the user to the back of the line |
| `auth:code:<emailHash>` | hash, TTL 10 min | gateway | one-time sign-in code: its HMAC (never the code itself) and the wrong attempts so far; deleted when used or after 5 wrong tries (#77, `openapi/auth.yaml`) |
| `auth:cooldown:<emailHash>` | string, TTL 30 s | gateway | at most one code per email every 30 s |
| `auth:rate:email:<emailHash>` | string (int), TTL 1 h | gateway | codes sent to one email in the last hour (at most 5) |
| `auth:rate:ip:<ip>` | string (int), TTL 10 min | gateway | code requests from one client IP (at most 20). `emailHash` = hex SHA-256 of the lowercased email, so no key contains an address |
| `idem:<key>` | string, TTL | booking | stored response for idempotency keys. Reserve uses `idem:reserve:<userId>:<Idempotency-Key>` (scoped per user, TTL `IDEMPOTENCY_TTL_SECONDS`, default 24h); it is only a cache, the derived `holdId` keeps retries safe without it |
| `{evt:<eid>}:avail` | hash | projector | read model: availability counts `available`, `held`, `sold`, and `sections`: a JSON array of per-section counts `{id, name, tier, priceCents, mapShapeId, viewImage, available, held, sold}` (#134), written in the same `HSET` |
| `{evt:<eid>}:projector:processed` | set | projector | processed Kafka event IDs for deduplication |
| `events:list` | string (json) | projector | read model: event listing |

## Queue token format (ingress)
`<base64url(eventId)>.<random>`: opaque to clients, but the prefix lets ingress find the event's keys from a token alone.
eventId and userId must match `^[A-Za-z0-9_.@-]{1,64}$` (also prevents Redis key/hash-tag injection).

## Contract between ingress and admission
- Admission picks the lowest scores from `:queue` (`ZRANGE ... 0 n-1`), looks up each owner in `:owners`, signs the tokens, then in one Lua script for each: `ZREM :queue` and, only if that removed it, `HSET :admitted <queueToken> <admissionToken>`. Redis Lua cannot HMAC, so signing happens between the read and the script; the conditional `ZREM` makes concurrent admitters safe.
- A user whose token is in neither `:queue` nor `:admitted` is reported as `EXPIRED`.
- A user who re-joins after being admitted is **not** re-queued while their admission token is still valid (their `:user:` key still points at the same token). Once that token has expired (by its `exp` claim), or their queue token is `EXPIRED`, re-joining puts them at the back of the line with a new queue token and sequence number, and admission admits them again in FIFO order. The old token's `:admitted` entry is kept as history (issue #92).
