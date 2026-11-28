# D1 drill: kill one ingress node mid-sale, FIFO still holds (#40)

- **Owner:** Thanzeel
- **Result:** **PASS**, 3 runs in a row (Nov 28, `main` at `10ac882` plus this change)
- **Script:** `drills/d1/drill.sh`, about 75 seconds, exit code 0 means pass

## What it proves

One of the three waiting-room replicas can crash (`docker kill`, no clean shutdown) in the middle of a flash sale, and:

- everyone still gets into the line, **exactly once**;
- the line has **no gaps and no duplicates** (sequence 1..N);
- whoever joined first is **ahead** of whoever joined later;
- users who were waiting on the dead replica **keep their place**: they reconnect with the same token on another replica, their position never goes up, and nobody is reported `EXPIRED`;
- admission still lets users in **strictly in line order**;
- the line keeps working on 2 replicas, and the restarted replica rejoins.

## How to run

```bash
npm install
docker compose -f infra/docker-compose.yml up -d --build   # or just: redis ingress-1 ingress-2 ingress-3 admission proxy
./drills/d1/drill.sh            # logs go to a temp dir; set D1_LOGS=/some/dir to keep them
```

It goes through the public entry point (nginx on :8080) and reads Redis on :6379 to check the line. Each run uses a fresh event id (`d1-<time>`) and deletes its Redis keys at the end, so it does not touch the demo events.
Options: `D1_REPLICA` (which replica to kill, default `ingress-2`), `D1_USERS` (2000), `D1_JOIN_SECONDS` (20), `D1_KILL_AFTER` (8).

## What the drill does

**Part 1, crash mid-sale** (`drills/d1/load.mjs`). 2000 users join one event at a steady 100 joins/s for 20 s. Each user then waits the way the React waiting room does (`frontend/src/WaitingRoom.jsx`): it opens the SSE stream `/queue/stream`, and if the stream drops it falls back to polling `/queue/status` with the same token. At **t = 8 s**, while joins are still arriving and about 800 users are waiting, the drill runs `docker kill` on `ingress-2`. Admission keeps admitting the line at its normal rate meanwhile. The users keep waiting for 12 s after the last join, then the drill checks the line in Redis.

We use a Node script instead of k6 here because the checks need each user's exact send and receive times and their SSE reconnects, and k6 has no SSE client.

**Part 2, one replica down.** `npm run check:fifo` with `EXPECT_REPLICAS=2` while `ingress-2` is still dead: 30 sequential joins in exact order, 600 concurrent joins plus 120 duplicates, SSE through the proxy.

**Part 3, recovery.** `docker start` the replica, wait for its health check and for nginx to re-resolve it, then `npm run check:fifo` again with all 3 replicas.

## Results (Nov 28, 3 runs in a row)

These runs used the compose stack (Redis, 3 ingress replicas, admission, the nginx proxy with `infra/nginx/nginx.conf`), with the services started from the checkout on `node:22-alpine` instead of the built images. The code and the proxy config are the same.

| Check | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Users in line | 2000/2000 ✅ | 2000/2000 ✅ | 2000/2000 ✅ |
| Sequence numbers exactly 1..2000 (no gaps, no duplicates) | ✅ | ✅ | ✅ |
| FIFO by request order: everyone who finished joining before you is ahead of you | 0 violations / 1995 users ✅ | 0 / 1996 ✅ | 0 / 1996 ✅ |
| Joins answered by the dead replica after the kill | 0 of 1178 ✅ | 0 of 1176 ✅ | 0 of 1174 ✅ |
| SSE streams cut by the kill, resumed with the same token | 256/256 ✅ | 254/254 ✅ | 249/249 ✅ |
| `EXPIRED` users, positions that went up | 0, 0 ✅ | 0, 0 ✅ | 0, 0 ✅ |
| Admission order (`:admission-order`) | seq 1..200 in order ✅ | ✅ | ✅ |
| Waiting + admitted = joined | 1800 + 200 = 2000 ✅ | ✅ | ✅ |
| Joins the proxy retried on another replica | 0 | 0 | 1 |
| Joins that came back 502 and the browser retried | 1 | 0 | 0 |
| Join latency p50 / p99 around the kill (ms) | 1 / 59 | 2 / 49 | 2 / 37 |
| `check:fifo` on 2 replicas, then on 3 after restart | ✅ ✅ | ✅ ✅ | ✅ ✅ |

Admission stopped at 200 admitted because that is its in-flight cap (`ADMIT_MAX_INFLIGHT`, T4) and the drill users never check out, so nobody releases a lease. That is the expected backpressure, not a stall.

Before the kill the proxy spread joins evenly (about 265 per replica). After it, all joins went to the two live replicas.

## What we saw, and what we changed

- **Streams on the dead replica were cut, then resumed.** About 250 users had their SSE stream on `ingress-2`. nginx logged `upstream prematurely closed connection` for each one. Every one of them got their status again by polling through the proxy, which sent them to `ingress-1` or `ingress-3`. Any replica can answer for any token, because the line lives in Redis and not in the replica.
- **A join in flight on the dead replica was retried by the proxy.** In run 3 one join was being processed when the replica died (`recv() failed (104: Connection reset by peer)`). nginx retried it on another replica (`proxy_next_upstream ... non_idempotent` on `/queue/join`). That retry is safe because join is idempotent per (event, user). If the dead replica had already run the Lua script, the retry returns the same token and the same place.
- **A few joins still got a 502, so the browser now retries them.** In the first, exploratory run (before the change below), 67 of 2000 joins (3.4%) waited 5 s on a connect timeout to the dead replica's address and then got `502 no live upstreams`. That happened because nginx re-resolved the upstream (`resolve`, every 5 s) while those requests were waiting to retry. Every one of those users joined on their own retry with the correct place, and FIFO and the other checks all passed. But in the real UI the user would have seen an error. So `joinQueue` in `frontend/src/api.js` now retries a join 3 times (after 300 ms, 1 s and 2 s) on 502/503/504 or a dropped connection. That is safe for the same reason: join is idempotent. The drill client uses the same retry policy. In the 3 recorded runs, 1 join needed it.

## Why it holds

| Failure | What protects it |
|---|---|
| Replica dies holding part of the line | The line is not in the replica: sequence (`INCR`) and queue (`ZADD`) live in one Redis hash slot, so every replica sees the same line |
| Two replicas sequence at the same moment | One Lua script per join; Redis runs scripts one at a time, so the sequence is a single global order |
| Join in flight when the replica dies | The proxy retries `/queue/join` on another replica (`proxy_next_upstream error timeout non_idempotent`); join is idempotent, so a repeat returns the same token and place |
| Proxy gives up on a join (502) | The browser retries the join; same idempotency |
| SSE stream to the dead replica drops | Client reconnects or polls with the same opaque token; any replica can answer for any token |
| Dead replica still gets traffic | nginx `max_fails=3 fail_timeout=2s` marks it down, and `resolve` drops it from DNS; nobody was answered by it after the kill |
| Admission during the crash | Admission reads the line from Redis (`ZRANGE` lowest scores) and is not affected by an ingress replica dying |
