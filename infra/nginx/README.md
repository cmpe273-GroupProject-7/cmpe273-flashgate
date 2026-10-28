# Edge proxy

NGINX in front of the three `ingress` replicas: the only public entry point (`http://localhost:8080`).

| Path | Goes to | Notes |
|---|---|---|
| `POST /queue/join` | ingress-1..3 | retried on another replica if one is down (join is idempotent per user) |
| `GET /queue/status` | ingress-1..3 | |
| `GET /queue/stream` | ingress-1..3 | SSE: unbuffered, 1h read timeout |
| `/bookings*` | gateway | |
| `/events*` | query | |
| `/healthz` | proxy itself | |

`least_conn` balancing (SSE streams are long-lived). Replicas use `resolve`, so the proxy starts and keeps routing
while one is stopped. Every response carries `X-Upstream` with the replica(s) tried.

## Why FIFO survives multiple replicas
Ingress keeps no ordering state of its own. Every join runs the same Lua script on the one Redis
(`INCR {evt:E}:seq` + `ZADD {evt:E}:queue`), so the replica a user hits doesn't matter.

## Check it
```bash
npm run up                  # or just: docker compose -f infra/docker-compose.yml up -d redis ingress-1 ingress-2 ingress-3 proxy
npm run check:fifo          # 30 sequential joins over all replicas get seq 1..30 in order;
                            # 600 concurrent users (+120 duplicate joins) get exactly 31..630; SSE works through the proxy
```

Drill D1 (kill an ingress node mid-sale):
```bash
CONCURRENT=5000 EXPECT_REPLICAS=2 npm run check:fifo &
sleep 1.5 && docker kill infra-ingress-2-1
```
Expected: the check still passes. In-flight joins on the killed replica fail over to another one (the script prints how many).

Results from the first run (Oct 28, local Docker): 3000 concurrent users, all checks passed twice; killing one replica during a
5000-user burst: 0 errors, 3 requests failed over, sequence 31..5030 with no gaps or duplicates.
