# Redis keys (v1)

Cluster-safe: keys for one event share the hash tag `{evt:<eventId>}` so Lua scripts can touch them together.

| Key | Type | Owner | Purpose |
|---|---|---|---|
| `{evt:<eid>}:seq` | string (int) | ingress | atomic global sequencer (`INCR` inside Lua) |
| `{evt:<eid>}:queue` | sorted set | ingress/admission | member = queue token, score = sequence number (FIFO) |
| `{evt:<eid>}:user:<uid>` | string | ingress | user's queue token (prevents joining twice) |
| `{evt:<eid>}:admitted` | set / hash | admission | admitted queue tokens (+ in-flight count) |
| `{evt:<eid>}:inflight` | string (int) | admission | current bounded in-flight count |
| `admission:used:<jti>` | string, TTL | gateway | replay protection |
| `idem:<key>` | string, TTL | booking | stored response for idempotency keys |
| `avail:<eid>` | hash | projector | read model: availability counts |
| `events:list` | string (json) | projector | read model: event listing |
