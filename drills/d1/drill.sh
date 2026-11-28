#!/usr/bin/env bash
# D1 drill (#40): kill one ingress replica in the middle of a flash sale; FIFO still holds.
# Results and how to read them: drills/d1/README.md.
#
# Part 1 (crash mid-sale): 2000 users join one event through the nginx proxy over 20 s and wait like the React
#   waiting room (SSE, then polling if the stream drops). At t=8 s the drill `docker kill`s one ingress replica.
#   Pass: everyone is in line exactly once, sequence 1..N with no gaps, whoever joined first is ahead, no one
#   retried or expired, cut streams resumed on the other replicas, and admission let users in strictly in order.
# Part 2 (one replica down): `npm run check:fifo` with 2 replicas while the killed one is still down.
# Part 3 (recovery): start the replica again; the proxy sends it traffic again and `npm run check:fifo` passes on 3.
#
# Needs: `npm install` at the repo root and the stack up, at least
#   `docker compose -f infra/docker-compose.yml up -d --build redis ingress-1 ingress-2 ingress-3 admission proxy`.
# Env: D1_REPLICA (ingress-2), D1_USERS (2000), D1_JOIN_SECONDS (20), D1_KILL_AFTER (8), D1_LOGS (a temp dir).
set -u
cd "$(dirname "$0")/../.."
L=${D1_LOGS:-$(mktemp -d)}; mkdir -p "$L"; echo "logs: $L"
B=${D1_PROXY_URL:-http://localhost:8080}
REPLICA=${D1_REPLICA:-ingress-2}
cid() { docker ps -a -q --filter "label=com.docker.compose.service=$1" | head -1; }
running() { [ "$(docker inspect -f '{{.State.Running}}' "$(cid "$1")" 2>/dev/null)" = true ]; }
fail=0; check() { if [ "$2" = "$3" ]; then echo "  PASS  $1 ($2)"; else echo "  FAIL  $1: got $2, want $3"; fail=1; fi; }

for r in ingress-1 ingress-2 ingress-3 admission proxy redis; do
  running $r || { echo "$r is not running; start the stack first (see the top of this script)"; exit 1; }
done
curl -sf -m 2 "$B/healthz" >/dev/null || { echo "proxy $B not answering"; exit 1; }
[ -d node_modules/ioredis ] || { echo "run npm install at the repo root first"; exit 1; }
C=$(cid "$REPLICA")
IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$C")
PROXY=$(cid proxy)
SINCE=$(date -u +%Y-%m-%dT%H:%M:%SZ)

echo "== part 1: ${D1_USERS:-2000} users join over ${D1_JOIN_SECONDS:-20}s; docker kill $REPLICA ($IP) at ${D1_KILL_AFTER:-8}s"
USERS=${D1_USERS:-2000} JOIN_SECONDS=${D1_JOIN_SECONDS:-20} KILL_AFTER_SECONDS=${D1_KILL_AFTER:-8} \
  KILL_CMD="docker kill $C" KILLED_ADDR="$IP:3001" PROXY_URL=$B D1_LOGS=$L \
  node drills/d1/load.mjs 2>&1 | tee "$L/part1.txt"
[ "${PIPESTATUS[0]}" = 0 ] || fail=1
check "$REPLICA stayed down (restart policy does not bring back a killed container)" "$(running $REPLICA && echo up || echo down)" down

echo "== what the proxy saw (nginx log)"
docker logs --since "$SINCE" "$PROXY" > "$L/proxy.log" 2>&1
echo "  upstream errors logged by nginx: $(grep -cE '\[(error|warn)\].*upstream' "$L/proxy.log")"
grep -E '\[(error|warn)\].*upstream' "$L/proxy.log" | sed -E 's/.*\] [0-9#]+: \*[0-9]+ //; s/, client:.*request: "([A-Z]+ [^ ?]+).*/  (\1)/' | sort | uniq -c | sort -rn | head -5
echo "  join requests that nginx answered with 5xx: $(grep -c '"POST /queue/join[^"]*" 5' "$L/proxy.log")"

echo "== part 2: FIFO check with $REPLICA down (2 replicas)"
EXPECT_REPLICAS=2 PROXY_URL=$B npm run -s check:fifo 2>&1 | tee "$L/part2.txt" | sed 's/^/  /'
[ "${PIPESTATUS[0]}" = 0 ] || fail=1

echo "== part 3: start $REPLICA again"
docker start "$C" >/dev/null
for i in $(seq 1 30); do docker exec "$C" wget -qO- localhost:3001/healthz >/dev/null 2>&1 && break; sleep 1; done
sleep 6 # nginx re-resolves every 5 s and forgets the failure after fail_timeout
echo "  $REPLICA healthy after ${i}s"
EXPECT_REPLICAS=3 PROXY_URL=$B npm run -s check:fifo 2>&1 | tee "$L/part3.txt" | sed 's/^/  /'
[ "${PIPESTATUS[0]}" = 0 ] || fail=1

[ $fail = 0 ] && echo "D1 RESULT: PASS" || echo "D1 RESULT: FAIL"
exit $fail
