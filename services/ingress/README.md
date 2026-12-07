# ingress

- **Owner:** Thanzeel
- **Port:** 3001
- **Responsibility:** the front door of the waiting room. Gives every user a fair FIFO place in line and reports their status.

## How it works
`POST /queue/join` runs one Lua script in Redis that, atomically: returns the existing place if the user already joined, otherwise
`INCR`s the event's global sequence, `ZADD`s the user's opaque queue token to the event's Sorted Set with that sequence as the score,
and remembers the token for the user (plus token -> userId in `:owners`, which admission needs for the JWT `sub`). Because the sequencer and queue live in one hash-tagged slot, ordering is strict across any
number of ingress nodes. Position = `ZRANK + 1`.

If the user's admission token has expired, was already used for a reservation (`admission:used:<jti>`, written by the
gateway), or their token is `EXPIRED`, join hands out a new place at the back of the line instead of the dead token:
one pass is one turn. A second Lua script swaps the user's token only if it is still the old one, so concurrent re-joins create one new place (#92). See `contracts/redis-keys.md` for the key layout and the ingress/admission contract.

| Endpoint | Purpose |
|---|---|
| `POST /queue/join` `{eventId, userId}` | join (idempotent; re-queues at the back after the admission token expires) -> `{queueToken, position, state}` |
| `GET /queue/status?token=` | `WAITING` (+position, estimatedWaitSeconds) / `ADMITTED` (+admissionToken) / `EXPIRED` |
| `GET /queue/stream?token=` | same payload as Server-Sent Events until admitted/expired |

Metrics: `queue_joins_total{outcome}`, `queue_depth{event}`, plus HTTP latency and process metrics.
Env: `PORT`, `REDIS_URL`, `STREAM_INTERVAL_MS` (1000), `DEFAULT_ADMIT_RATE` (10 users/s),
`INGRESS_EVENT_CHECK` (`off`; `on` in the AWS override).

**Only real events (#117).** With `INGRESS_EVENT_CHECK=on`, a join for an event that is not in `events:list` (written
by the projector from Postgres) gets `404 unknown_event` and writes nothing to Redis, so made-up event ids cannot fill
Redis or slow admission down. The list is cached for 5 s. If `events:list` is missing (projector not started), joins
are allowed and a warning is logged: a read-model outage must not stop a sale. Off in dev because `check:fifo` and the
k6 waiting-room test join throwaway events.

## Run / test
```bash
npm run infra:up                       # Redis etc.
npm run dev -w @flashgate/ingress
npm test -w @flashgate/ingress         # needs Redis (REDIS_URL or TEST_REDIS_URL); tests skip if unreachable
```

## Status
- [x] Skeleton running
- [x] Atomic sequencer + Sorted Set FIFO, status, SSE
- [x] Tests: 500 concurrent joins over 5 simulated nodes, idempotent join, HTTP, SSE
- [x] 3 replicas behind the NGINX proxy, FIFO verified with `npm run check:fifo` (T2)
- [x] Grafana panels: queue depth, joins/s, replica up (FlashGate overview, T5)
- [x] Re-join after the admission token expires gets a new place at the back instead of the dead token (#92)
- [x] Re-join after the admission token was used for a reservation also gets a new place at the back (#164)
