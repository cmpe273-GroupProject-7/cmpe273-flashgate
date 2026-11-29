#!/usr/bin/env bash
# D4 drill (#24): abandoned checkout. A user reserves seats and walks away without paying; the hold expires, the
# seats go back on sale, and every part of the system agrees about it: inventory, saga, read model, notification.
# Runs against the full Docker stack (proxy -> ingress -> admission -> gateway -> booking -> inventory, plus
# outbox-publisher, saga, payment, notification, projector, query). Results and how to read them: drills/d4/README.md.
#
#   A. Abandon: user A joins, is admitted, reserves 2 seats and never pays.
#      While held: 2 seats HELD, saga HELD, read model available -2 / held +2.
#   B. Expiry: once the hold is past its deadline the expiry worker frees it. Hold EXPIRED, seats AVAILABLE,
#      exactly one inventory-released (EXPIRED) published, saga RELEASED (EXPIRED), one EXPIRED message to the user,
#      read model back where it started, GET /bookings says EXPIRED, and a late Pay gets 409 and charges nothing.
#   C. Resale: user B gets exactly the seats A abandoned and buys them: CONFIRMED, seats SOLD to B.
#   D. Expiry while inventory is down: user D reserves, then inventory is killed (docker kill) until past the deadline.
#      Pay is refused although no worker has run; after the restart the hold expires exactly once.
#
# Needs: the full stack (`docker compose -f infra/docker-compose.yml up -d --build`) and 6 free seats on evt-demo-1.
# The hold TTL is booking's HOLD_TTL_SECONDS (300 s by default). If it is not D4_HOLD_TTL, the drill restarts booking
# with D4_HOLD_TTL for the run and puts the old value back at the end.
# Env: D4_BASE_URL (localhost:8080, the nginx proxy), D4_HOLD_TTL (20 seconds).
set -u
cd "$(dirname "$0")/../.."
B=${D4_BASE_URL:-localhost:8080}
TTL=${D4_HOLD_TTL:-20}
EVT=evt-demo-1
PG=infra-postgres-1 INV=infra-inventory-1 BKG=infra-booking-1 RDS=infra-redis-1
COMPOSE="docker compose -f infra/docker-compose.yml"
q() { docker exec $PG psql -U flashgate -d flashgate -tAc "$1"; }
js() { node -pe "const o=JSON.parse(require('fs').readFileSync(0)); $1"; }
claim() { echo "$1" | cut -d. -f2 | node -pe "JSON.parse(Buffer.from(require('fs').readFileSync(0, 'utf8').trim(), 'base64url')).$2"; }
metric() { curl -s "$1/metrics" | awk -v m="$2" 'index($0, m) == 1 {s += $NF} END {print s + 0}'; }
T0=$(date +%s); RUN=d4-$T0
note() { echo "  [$(( $(date +%s) - T0 ))s] $*"; }
fail=0; check() { if [ "$2" = "$3" ]; then echo "  PASS  $1 ($2)"; else echo "  FAIL  $1: got $2, want $3"; fail=1; fi; }
wait_sql() { local i; for i in $(seq 1 "$1"); do [ "$(q "$2")" = "$3" ] && return 0; sleep 1; done; return 1; }   # wait_sql <s> <sql> <want>
wait_avail() { local i; for i in $(seq 1 "$1"); do [ "$(avail)" = "$2" ] && return 0; sleep 1; done; return 1; }    # wait_avail <s> "<a> <h> <s>"
healthy() { local i; for i in $(seq 1 60); do curl -sf -m 2 "localhost:$1/healthz" >/dev/null && return 0; sleep 1; done; return 1; }

# The read model as the UI sees it: "available held sold".
avail() { curl -s "$B/events/$EVT/availability" | js '[o.available, o.held, o.sold].join(" ")'; }
# Join the waiting room and wait for admission; prints the admission token.
admit() {
  local t s
  t=$(curl -s -X POST "$B/queue/join" -H 'content-type: application/json' -d "{\"eventId\":\"$EVT\",\"userId\":\"$1\"}" | js o.queueToken)
  for _ in $(seq 1 60); do s=$(curl -s "$B/queue/status?token=$t"); [ "$(echo "$s" | js o.state)" = ADMITTED ] && break; sleep 1; done
  echo "$s" | js o.admissionToken
}
# Reserve 2 seats with the admission token; prints booking's JSON answer.
reserve() {
  curl -s -X POST "$B/bookings/reserve" -H 'content-type: application/json' -H "Authorization: Bearer $2" \
    -H "Idempotency-Key: r-$1" -d "{\"eventId\":\"$EVT\",\"userId\":\"$1\",\"quantity\":2}"
}
pay() { curl -s -o /dev/null -w '%{http_code}' -X POST "$B/bookings/$1/pay" -H 'content-type: application/json' -H "Idempotency-Key: $2" -d '{"paymentMethod":"tok_visa"}'; }
status_of() { curl -s "$B/bookings/$1" | js o.status; }
shift_avail() { echo "$1" | awk -v da="$2" -v dh="$3" -v ds="$4" '{print $1+da, $2+dh, $3+ds}'; }   # shift_avail "<a h s>" da dh ds

for p in 3002 3003 3004 3005 3006 3007 3008 3009 3010 3011; do curl -sf -m 2 "localhost:$p/healthz" >/dev/null || { echo "service on :$p is not up; start the Docker stack first"; exit 1; }; done
curl -sf -m 2 "$B/events/$EVT/availability" >/dev/null || { echo "proxy $B or the read model is not answering"; exit 1; }
FREE=$(q "select count(*) from tickets where event_id='$EVT' and status='AVAILABLE'")
[ "$FREE" -ge 6 ] || { echo "only $FREE free seats on $EVT, need 6"; exit 1; }

# Short holds for the drill: restart booking with D4_HOLD_TTL if it runs with another TTL, and restore it on exit.
OLD_TTL=$(docker exec $BKG printenv HOLD_TTL_SECONDS 2>/dev/null || echo 300)
restore() { [ "$OLD_TTL" = "$TTL" ] || { HOLD_TTL_SECONDS=$OLD_TTL $COMPOSE up -d --no-deps booking >/dev/null 2>&1; echo "  booking restored to HOLD_TTL_SECONDS=$OLD_TTL"; }; }
if [ "$OLD_TTL" != "$TTL" ]; then
  note "booking holds for ${OLD_TTL}s; restarting it with HOLD_TTL_SECONDS=$TTL for the drill"
  HOLD_TTL_SECONDS=$TTL $COMPOSE up -d --no-deps booking >/dev/null 2>&1
  healthy 3004 || { echo "booking did not come back"; restore; exit 1; }
fi
trap restore EXIT

echo "== A. user A reserves 2 seats and walks away"
BASE=$(avail); note "read model before: available/held/sold = $BASE"
UA=$RUN-a; TA=$(admit "$UA")
RA=$(reserve "$UA" "$TA"); HA=$(echo "$RA" | js o.holdId); SEATS_A=$(echo "$RA" | js 'o.ticketIds.join(",")')
note "hold $HA, seats $SEATS_A, expires $(echo "$RA" | js o.expiresAt)"
check "hold lasts the configured TTL (seconds)" "$(q "select round(extract(epoch from expires_at - created_at))::int from holds where id='$HA'")" "$TTL"
check "2 seats HELD by the hold" "$(q "select count(*) from tickets where hold_id='$HA' and status='HELD'")" 2
wait_sql 30 "select status from saga_state where hold_id='$HA'" HELD
check "saga recorded the booking" "$(q "select status from saga_state where hold_id='$HA'")" HELD
HELD_AVAIL=$(shift_avail "$BASE" -2 2 0); wait_avail 30 "$HELD_AVAIL"
check "read model: 2 seats moved from available to held" "$(avail)" "$HELD_AVAIL"

echo "== B. nobody pays: the hold expires"
note "waiting for the deadline and the expiry worker (runs every second)"
wait_sql $(( TTL + 30 )) "select status from holds where id='$HA'" EXPIRED || note "hold $HA did not expire in time"
note "expired $(q "select round(extract(epoch from now() - expires_at))::int from holds where id='$HA'")s after its deadline (includes this script's 1s polling)"
check "hold EXPIRED" "$(q "select status from holds where id='$HA'")" EXPIRED
check "both seats AVAILABLE again, no hold attached" "$(q "select count(*) from tickets where id in ($SEATS_A) and status='AVAILABLE' and hold_id is null")" 2
check "inventory-released events for the hold (count, reason)" "$(q "select count(*)||' '||string_agg(payload->>'reason', ',') from outbox where key='$HA' and topic='inventory-released'")" "1 EXPIRED"
wait_sql 30 "select count(*) from outbox where key='$HA' and topic='inventory-released' and published_at is not null" 1
check "the event was published to Kafka" "$(q "select count(*) from outbox where key='$HA' and topic='inventory-released' and published_at is not null")" 1
wait_sql 30 "select status||'/'||coalesce(release_reason, '') from saga_state where hold_id='$HA'" RELEASED/EXPIRED
check "saga agrees: RELEASED, reason EXPIRED" "$(q "select status||'/'||coalesce(release_reason, '') from saga_state where hold_id='$HA'")" RELEASED/EXPIRED
wait_sql 30 "select coalesce(string_agg(kind, ','), '') from notifications_sent where hold_id='$HA'" EXPIRED
check "the user got exactly one message, EXPIRED" "$(q "select coalesce(string_agg(kind, ','), '') from notifications_sent where hold_id='$HA'")" EXPIRED
wait_avail 30 "$BASE"
check "read model back to where it started" "$(avail)" "$BASE"
check "GET /bookings/{holdId} through the gateway" "$(status_of "$HA")" EXPIRED
check "a late Pay is refused" "$(pay "$HA" "pay-$UA")" 409
check "and starts no payment (payment-requested events / payments)" "$(q "select count(*) from outbox where key='$HA' and topic='payment-requested'")/$(q "select count(*) from payments where hold_id='$HA'")" 0/0

echo "== C. the next user gets the same seats and buys them"
UB=$RUN-b; TB=$(admit "$UB")
RB=$(reserve "$UB" "$TB"); HB=$(echo "$RB" | js o.holdId); SEATS_B=$(echo "$RB" | js 'o.ticketIds.join(",")')
note "hold $HB, seats $SEATS_B"
check "user B got exactly the seats A abandoned" "$SEATS_B" "$SEATS_A"
check "Pay accepted" "$(pay "$HB" "pay-$UB")" 202
wait_sql 60 "select status from saga_state where hold_id='$HB'" CONFIRMED || note "B did not confirm in 60s"
check "saga and hold CONFIRMED" "$(q "select s.status||'/'||h.status from saga_state s join holds h on h.id = s.hold_id where s.hold_id='$HB'")" CONFIRMED/CONFIRMED
check "the 2 seats are SOLD to B" "$(q "select count(*) from tickets where id in ($SEATS_A) and status='SOLD' and hold_id='$HB'")" 2
wait_sql 30 "select coalesce(string_agg(kind, ','), '') from notifications_sent where hold_id='$HB'" CONFIRMED
check "B got exactly one message, CONFIRMED" "$(q "select coalesce(string_agg(kind, ','), '') from notifications_sent where hold_id='$HB'")" CONFIRMED
SOLD_AVAIL=$(shift_avail "$BASE" -2 0 2); wait_avail 30 "$SOLD_AVAIL"
check "read model: the 2 seats now count as sold" "$(avail)" "$SOLD_AVAIL"

echo "== D. the hold expires while inventory is down"
EXPIRED_BEFORE=$(metric localhost:3005 inventory_holds_expired_total)   # read before the restart resets it
BEFORE_D=$(avail)
UD=$RUN-d; TD=$(admit "$UD")
RD=$(reserve "$UD" "$TD"); HD=$(echo "$RD" | js o.holdId); SEATS_D=$(echo "$RD" | js 'o.ticketIds.join(",")')
note "hold $HD, seats $SEATS_D; docker kill inventory"
docker kill $INV >/dev/null
wait_sql $(( TTL + 15 )) "select (expires_at < now() - interval '3 seconds')::text from holds where id='$HD'" true
check "past its deadline and nobody has expired it (status, past deadline)" "$(q "select status||'/'||(expires_at < now()) from holds where id='$HD'")" HELD/true
check "GET /bookings still answers while inventory is down" "$(status_of "$HD")" HELD
check "Pay is refused anyway: booking checks the deadline itself" "$(pay "$HD" "pay-$UD")" 409
docker start $INV >/dev/null; healthy 3005 || note "inventory did not come back"
note "inventory restarted"
wait_sql 30 "select status from holds where id='$HD'" EXPIRED || note "hold $HD did not expire after the restart"
check "expired once inventory was back" "$(q "select status from holds where id='$HD'")" EXPIRED
check "both seats AVAILABLE again" "$(q "select count(*) from tickets where id in ($SEATS_D) and status='AVAILABLE' and hold_id is null")" 2
check "exactly one inventory-released (count, reason)" "$(q "select count(*)||' '||string_agg(payload->>'reason', ',') from outbox where key='$HD' and topic='inventory-released'")" "1 EXPIRED"
wait_sql 30 "select status||'/'||coalesce(release_reason, '') from saga_state where hold_id='$HD'" RELEASED/EXPIRED
check "saga RELEASED/EXPIRED" "$(q "select status||'/'||coalesce(release_reason, '') from saga_state where hold_id='$HD'")" RELEASED/EXPIRED
wait_sql 30 "select coalesce(string_agg(kind, ','), '') from notifications_sent where hold_id='$HD'" EXPIRED
check "one EXPIRED message" "$(q "select coalesce(string_agg(kind, ','), '') from notifications_sent where hold_id='$HD'")" EXPIRED
wait_avail 30 "$BEFORE_D"
check "read model back to where D started" "$(avail)" "$BEFORE_D"
check "no payment for either abandoned hold" "$(q "select count(*) from payments where hold_id in ('$HA', '$HD')")" 0

echo "== notes"
LEASE=$(docker exec $RDS redis-cli ZSCORE "{evt:$EVT}:leases" "$(claim "$TA" qt)")
note "inventory_holds_expired_total before the restart: $EXPIRED_BEFORE; saga_outcomes_total{result=\"released_expired\"}: $(metric localhost:3006 'saga_outcomes_total{result="released_expired"')"
note "user A's admission lease after expiry: ${LEASE:-none} (score = lease end, ms). Nothing releases it early, so it counts toward ADMIT_MAX_INFLIGHT until it times out."
echo
[ $fail = 0 ] && echo "D4 drill PASSED" || echo "D4 drill FAILED"
exit $fail
