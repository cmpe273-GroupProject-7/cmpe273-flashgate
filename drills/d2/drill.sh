#!/usr/bin/env bash
# D2 drill (#27): kill -9 the saga (two copies) and notification at random moments while bookings are in flight,
# then force every Kafka message to be delivered again. Results and how to read them: drills/d2/README.md.
#
# Part 1 (chaos): real inventory, booking, payment, outbox-publisher, 2 sagas and notification on the local compose
#   Postgres/Kafka/Redis. 40 bookings; 12 saga kills (once both copies at the same time), 1 notification kill.
#   Pass: every booking ends CONFIRMED or RELEASED, charged at most once, one outcome event and one message each.
# Part 2 (replay): stop the consumers, reset the saga and notification consumer groups to the earliest offset
#   (as if every offset commit was lost), stop inventory and payment, restart the consumers.
#   Pass: every replayed event is skipped as a duplicate and the database does not change.
#
# Needs: `npm install` at the repo root and `docker compose -f infra/docker-compose.yml up -d postgres kafka redis`.
# Ports 3004-3009 and 3016 must be free. Uses the evt-demo-1 seats (2 per booking). Logs: $D2_LOGS (default: a temp dir).
set -u
cd "$(dirname "$0")/../.."
L=${D2_LOGS:-$(mktemp -d)}; mkdir -p "$L"; echo "logs: $L"
for p in 3004 3005 3006 3007 3008 3009 3016; do lsof -ti :$p >/dev/null 2>&1 && { echo "port $p busy"; exit 1; }; done
PG=infra-postgres-1 KAFKA=infra-kafka-1
# Existing databases do not re-run schema.sql on start; it is safe to apply again.
docker exec -i $PG psql -U flashgate -d flashgate -q < contracts/db/schema.sql 2>&1 | grep -v NOTICE
q() { docker exec $PG psql -U flashgate -d flashgate -tAc "$1"; }
metric() { curl -s "localhost:$1/metrics" | awk -v m="$2" 'index($0, m) == 1 {s += $NF} END {print s + 0}'; }

export SAGA_PAYMENT_TIMEOUT_MS=8000 SAGA_RETRY_CAP_MS=2000 SAGA_LEASE_MS=5000
export PAYMENT_LATENCY_MS=1500 PAYMENT_FAILURE_RATE=0.3 PAYMENT_RETRY_BASE_MS=500 PAYMENT_RETRY_CAP_MS=1000
SAGA_ENV="PAYMENT_URL=http://localhost:3007 INVENTORY_URL=http://localhost:3005"
T0=$(date +%s)
start() { # start <name> <port> [env...]
  local name=$1 port=$2; shift 2
  (cd services/$name && PORT=$port exec env "$@" node src/index.js >>"$L/$name-$port.log" 2>&1) &
  echo $! > "$L/$name-$port.pid"; disown $! 2>/dev/null
}
stop() { local f="$L/$2-$3.pid"; [ -f "$f" ] && kill "-$1" "$(cat "$f")" 2>/dev/null; rm -f "$f"; } # stop <signal> <name> <port>
kill9() { stop 9 "$1" "$2"; echo "  t=$(( $(date +%s) - T0 ))s kill -9 $1:$2" | tee -a "$L/chaos.txt"; }
up() { [ -f "$L/$1-$2.pid" ] || { start "$@"; echo "  t=$(( $(date +%s) - T0 ))s restart $1:$2" | tee -a "$L/chaos.txt"; }; }
shutdown() { for f in "$L"/*.pid; do [ -f "$f" ] && kill -TERM "$(cat "$f")" 2>/dev/null; rm -f "$f"; done; }
trap shutdown EXIT

start inventory 3005
start booking 3004 INVENTORY_URL=http://localhost:3005
start payment 3007
start outbox-publisher 3009
start saga 3006 $SAGA_ENV
start saga 3016 $SAGA_ENV
start notification 3008
# Fail fast if a service didn't come up (e.g. `npm install` not run), instead of waiting for bookings that never move.
healthy() { for p in 3004 3005 3006 3007 3008 3009 3016; do curl -sf "localhost:$p/healthz" >/dev/null || return 1; done; }
for i in $(seq 1 30); do healthy && break; sleep 1; done
healthy || { echo "a service did not start; see the logs in $L"; grep -l 'Error' "$L"/*.log; exit 1; }
sleep 3 # consumers join their groups
SOLD0=$(q "select count(*) from tickets where event_id='evt-demo-1' and status='SOLD'")
FREE=$(q "select count(*) from tickets where event_id='evt-demo-1' and status='AVAILABLE'")
[ "$FREE" -ge 80 ] || { echo "only $FREE free seats on evt-demo-1, need 80"; exit 1; }

reserve() { curl -s -X POST localhost:3004/bookings/reserve -H 'content-type: application/json' -H "Idempotency-Key: r-$1" \
  --data-raw "$(printf '{"eventId":"evt-demo-1","userId":"%s","quantity":2}' "$1")" | node -pe 'JSON.parse(require("fs").readFileSync(0)).holdId'; }
pay() { curl -s -o /dev/null -w '%{http_code}' -X POST localhost:3004/bookings/$1/pay -H 'content-type: application/json' \
  -H "Idempotency-Key: p-$1" --data-raw "$(printf '{"paymentMethod":"%s"}' "$2")"; }

N=40
echo "== part 1: $N bookings over ~6s (8 declined, 4 slow, 28 visa at 30% processor errors), chaos meanwhile"
: > "$L/holds.txt"
for i in $(seq 1 $N); do
  case $((i % 10)) in 0|5) m=tok_chargeDeclined ;; 3) m=tok_slow ;; *) m=tok_visa ;; esac
  ( h=$(reserve "d2-$T0-$i"); echo "$h $m" >> "$L/holds.txt"; pay "$h" "$m" >/dev/null ) &
  sleep 0.15
done &
LOAD=$!

# Chaos for ~25s: kill one saga copy every ~2s (alternating), restart it ~1s later; kill notification once;
# kill BOTH sagas at once at the end.
sleep 1
for r in 1 2 3 4 5; do
  kill9 saga 3006; sleep 1; up saga 3006 $SAGA_ENV; sleep 1.2
  kill9 saga 3016; sleep 1; up saga 3016 $SAGA_ENV; sleep 1.2
  [ $r = 2 ] && { kill9 notification 3008; sleep 2; up notification 3008; }
done
kill9 saga 3006; kill9 saga 3016; sleep 3; up saga 3006 $SAGA_ENV; up saga 3016 $SAGA_ENV
wait $LOAD

HOLDS=$(awk '{print "'\''"$1"'\''"}' "$L/holds.txt" | paste -sd, -)
IN="hold_id::text in ($HOLDS)"
echo "== waiting for every booking to finish (max 180s)"
for i in $(seq 1 180); do
  left=$(q "select count(*) from saga_state where $IN and status not in ('CONFIRMED','RELEASED')")
  missing=$(( N - $(q "select count(*) from saga_state where $IN") ))
  notes=$(q "select count(distinct hold_id) from notifications_sent where $IN")
  [ "$left" = 0 ] && [ "$missing" = 0 ] && [ "$notes" = "$N" ] && { echo "  all finished and notified after ${i}s"; break; }
  [ $((i % 15)) = 0 ] && echo "  ${i}s: in progress=$left not-started=$missing notified=$notes"
  sleep 1
done
sleep 3 # let the last events publish

echo "== part 1 results"
echo "bookings: $(wc -l < "$L/holds.txt" | tr -d ' ')"
echo "final saga states:"; q "select status||' '||coalesce(release_reason,'')||': '||count(*) from saga_state where $IN group by status, release_reason order by 1"
echo "by card:"; while read -r h m; do echo "$m $(q "select status||' '||coalesce(release_reason,'') from saga_state where hold_id='$h'")"; done < "$L/holds.txt" | sort | uniq -c
fail=0; check() { if [ "$2" = "$3" ]; then echo "  PASS  $1 ($2)"; else echo "  FAIL  $1: got $2, want $3"; fail=1; fi; }
echo "checks:"
check "not finished (stuck)" "$(q "select count(*) from saga_state where $IN and status not in ('CONFIRMED','RELEASED')")" 0
check "holds with >1 payment (double charge)" "$(q "select count(*) from (select hold_id from payments where $IN group by 1 having count(*)>1) x")" 0
check "confirmed holds without exactly 1 booking-confirmed" "$(q "select count(*) from saga_state s where s.$IN and s.status='CONFIRMED' and (select count(*) from outbox o where o.key=s.hold_id::text and o.topic='booking-confirmed')<>1")" 0
check "released holds with a booking-confirmed" "$(q "select count(*) from saga_state s where s.$IN and s.status='RELEASED' and exists (select 1 from outbox o where o.key=s.hold_id::text and o.topic='booking-confirmed')")" 0
check "released holds without exactly 1 inventory-released" "$(q "select count(*) from saga_state s where s.$IN and s.status='RELEASED' and (select count(*) from outbox o where o.key=s.hold_id::text and o.topic='inventory-released')<>1")" 0
check "saga vs inventory disagree" "$(q "select count(*) from saga_state s join holds h on h.id=s.hold_id where s.$IN and s.status<>h.status")" 0
check "confirmed but payment not SUCCEEDED" "$(q "select count(*) from saga_state s join payments p using (hold_id) where s.$IN and s.status='CONFIRMED' and p.status<>'SUCCEEDED'")" 0
check "users with != 1 message" "$(q "select count(*) from (select s.hold_id, (select count(*) from notifications_sent n where n.hold_id=s.hold_id) c from saga_state s where s.$IN) x where c<>1")" 0
check "seats sold = 2 x confirmed" "$(( $(q "select count(*) from tickets where event_id='evt-demo-1' and status='SOLD'") - SOLD0 ))" "$(( 2 * $(q "select count(*) from saga_state where $IN and status='CONFIRMED'") ))"
check "events processed twice by one consumer" "$(q "select count(*) from (select consumer, event_id from processed_events group by 1,2 having count(*)>1) x")" 0
echo "evidence that the kills interrupted real work:"
echo "  kills: $(grep -c 'kill -9' "$L/chaos.txt") (saga $(grep -c 'kill -9 saga' "$L/chaos.txt"), notification $(grep -c 'kill -9 notification' "$L/chaos.txt"))"
echo "  payment: charges resent with the same key after a saga crash: $(metric 3007 'payment_requests_total{result="replayed"')"
echo "  payment: processor retries: $(metric 3007 payment_retries_total)"
echo "  saga log lines 'ignored' (repeat or late events): $(cat "$L"/saga-*.log | grep -c 'ignored')"
echo "  saga 'PAID BUT NOT CONFIRMED' anomalies: $(cat "$L"/saga-*.log | grep -c 'PAID BUT')"

echo "== part 2: forced redelivery (every offset commit lost)"
snapshot() { q "select 'outbox='||(select count(*) from outbox)||' payments='||(select count(*) from payments)
  ||' notifications='||(select count(*) from notifications_sent)||' processed='||(select count(*) from processed_events)
  ||' saga '||coalesce((select string_agg(status||':'||c, ' ' order by status) from (select status, count(*) c from saga_state group by 1) x), '')
  ||' holds '||coalesce((select string_agg(status||':'||c, ' ' order by status) from (select status, count(*) c from holds group by 1) x), '')"; }
for p in 3006 3016; do stop TERM saga $p; done; stop TERM notification 3008
stop TERM inventory 3005; stop TERM payment 3007   # any real redo would now fail loudly
sleep 3
kg() { docker exec $KAFKA /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 "$@" 2>&1; }
lag() { kg --describe --group "$1" | awk '$6 ~ /^[0-9]+$/ {s += $6} END {print s + 0}'; }
# The reset only works on an empty group; stopped members leave within the session timeout. While the group is
# still active the tool prints "Error: ..." AND the NEW-OFFSET header, so check for the error, not the header.
for g in saga notification; do
  ok=no
  for i in $(seq 1 30); do
    out=$(kg --group $g --reset-offsets --to-earliest --all-topics --execute)
    if ! grep -q '^Error' <<<"$out" && grep -q 'NEW-OFFSET' <<<"$out"; then ok=yes; break; fi
    sleep 2
  done
  [ $ok = yes ] || { echo "could not reset consumer group $g: $out"; exit 1; }
  [ "$(lag $g)" -gt 0 ] || { echo "reset of group $g left no messages to replay"; exit 1; }
  echo "  reset group $g to earliest: $(lag $g) messages to replay"
done
BEFORE=$(snapshot); echo "  before: $BEFORE"
for f in "$L"/saga-*.log "$L"/notification-*.log; do : > "$f"; done   # only count errors from the replay
start saga 3006 $SAGA_ENV; start saga 3016 $SAGA_ENV; start notification 3008
for i in $(seq 1 120); do
  sleep 1
  [ $i -gt 10 ] && [ "$(lag saga)" = 0 ] && [ "$(lag notification)" = 0 ] && { echo "  replay caught up after ${i}s"; break; }
done
sleep 2
AFTER=$(snapshot); echo "  after:  $AFTER"
dups() { metric $1 consumer_duplicates_skipped_total; }
echo "  duplicates skipped: saga:3006=$(dups 3006) saga:3016=$(dups 3016) notification:3008=$(dups 3008)"
# Ignored: kafkajs logs "Topic creation errors" at every start because the topics already exist.
ERR=$(cat "$L"/saga-*.log "$L"/notification-*.log | grep -v 'CreateTopics' | grep -ciE '"level":"?(error|50)|unhandled|ECONNREFUSED')
check "database unchanged by the replay (after = before)" "$AFTER" "$BEFORE"
check "errors during the replay" "$ERR" 0
check "replayed events seen" "$([ $(( $(dups 3006) + $(dups 3016) )) -gt 0 ] && [ "$(dups 3008)" -gt 0 ] && echo yes || echo no)" yes

echo "== shutdown"; shutdown; sleep 3
[ $fail = 0 ] && echo "D2 RESULT: PASS" || echo "D2 RESULT: FAIL"
exit $fail
