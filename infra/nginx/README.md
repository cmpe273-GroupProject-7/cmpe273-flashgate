# Edge proxy

NGINX in front of the three `ingress` replicas: the only public entry point (`http://localhost:8080`).
It also serves the React app, so the UI and every API it calls share one origin (no CORS, no per-service ports).

| Path | Goes to | Notes |
|---|---|---|
| `POST /queue/join` | ingress-1..3 | retried on another replica if one is down (join is idempotent per user) |
| `GET /queue/status` | ingress-1..3 | |
| `GET /queue/stream` | ingress-1..3 | SSE: unbuffered, 1h read timeout |
| `/bookings*` | gateway | |
| `/events*` | query | |
| `/healthz` | proxy itself | |
| `/` (anything else) | the built React app | baked into the image by `Dockerfile`; unknown paths fall back to `index.html` |
| `/assets/*` | the built React app | Vite fingerprints these, so they are cached for a year |

`least_conn` balancing (SSE streams are long-lived). Replicas use `resolve`, so the proxy starts and keeps routing
while one is stopped. Every proxied response carries `X-Upstream` with the replica(s) tried.

## The image
`infra/nginx/Dockerfile` builds `frontend/` (`npm run build -w frontend`) and copies `dist/` into `nginx:1.27-alpine`
next to `nginx.conf`. Compose still mounts `nginx.conf`, so a config change only needs `docker compose restart proxy`;
a frontend change needs `docker compose up -d --build proxy`. `Dockerfile.dockerignore` keeps the build context to
the root `package*.json`, `frontend/` and `nginx.conf`. `infra/test/proxy.test.js` checks that every call in
`frontend/src/api.js` routes to the right service and that the image serves what NGINX expects.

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
