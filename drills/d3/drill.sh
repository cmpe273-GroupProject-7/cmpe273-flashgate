#!/usr/bin/env bash
# D3 drill (#28): every way a payment can be duplicated, and the user is still charged once and confirmed once.
# Runs against the full Docker stack (proxy -> ingress -> admission -> gateway -> booking ... saga, payment).
# Results and how to read them: drills/d3/README.md.
#
#   A. The user double-clicks Pay (10 identical requests at once), then pays again from a second tab (new key).
#   B. The saga retries the charge (10 identical charge requests at once, as after a crash), and a charge with a
#      different key for the same hold. Plus 10 racing first charges for a brand-new hold: exactly one is created.
#   C. The payment result arrives twice: the outbox resends the same message (same eventId), and a second
#      "callback" with a new eventId and the same content is injected.
#   D. The payment service is killed (docker kill) while the charge is in progress, then started again.
#
# Needs: `docker compose -f infra/docker-compose.yml up -d --build` (all services healthy) and 8 free seats on evt-demo-1.
set -u
cd "$(dirname "$0")/../.."
B=${D3_BASE_URL:-localhost:8080}   # the public entry point (nginx proxy)
PAY=${D3_PAYMENT_URL:-localhost:3007}
PG=infra-postgres-1 PAYC=infra-payment-1
q() { docker exec $PG psql -U flashgate -d flashgate -tAc "$1"; }
js() { node -pe "const o=JSON.parse(require('fs').readFileSync(0)); $1"; }
metric() { curl -s "$1/metrics" | awk -v m="$2" 'index($0, m) == 1 {s += $NF} END {print s + 0}'; }
T0=$(date +%s); RUN=d3-$T0
note() { echo "  [$(( $(date +%s) - T0 ))s] $*"; }
fail=0; check() { if [ "$2" = "$3" ]; then echo "  PASS  $1 ($2)"; else echo "  FAIL  $1: got $2, want $3"; fail=1; fi; }

for p in 3002 3003 3004 3005 3006 3007 3008 3009; do curl -sf -m 2 "localhost:$p/healthz" >/dev/null || { echo "service on :$p is not up; start the Docker stack first"; exit 1; }; done
curl -sf -m 2 "$B/events" >/dev/null || { echo "proxy $B not answering"; exit 1; }
FREE=$(q "select count(*) from tickets where event_id='evt-demo-1' and status='AVAILABLE'")
[ "$FREE" -ge 8 ] || { echo "only $FREE free seats on evt-demo-1, need 8"; exit 1; }

# Join the queue, get admitted, reserve 2 seats; prints the holdId.
book() {
  local u=$1 t s a
  t=$(curl -s -X POST $B/queue/join -H 'content-type: application/json' -d "{\"eventId\":\"evt-demo-1\",\"userId\":\"$u\"}" | js o.queueToken)
  for _ in $(seq 1 60); do s=$(curl -s "$B/queue/status?token=$t"); [ "$(echo "$s" | js o.state)" = ADMITTED ] && break; sleep 1; done
  a=$(echo "$s" | js o.admissionToken)
  curl -s -X POST $B/bookings/reserve -H 'content-type: application/json' -H "Authorization: Bearer $a" \
    -H "Idempotency-Key: r-$u" -d "{\"eventId\":\"evt-demo-1\",\"userId\":\"$u\",\"quantity\":2}" | js o.holdId
}
pay() { curl -s -o /dev/null -w '%{http_code}\n' -X POST $B/bookings/$1/pay -H 'content-type: application/json' -H "Idempotency-Key: $2" -d "{\"paymentMethod\":\"$3\"}"; }
wait_final() { # wait_final <holdId> <max seconds>
  for _ in $(seq 1 $2); do case $(q "select status from saga_state where hold_id='$1'") in CONFIRMED|RELEASED) return 0 ;; esac; sleep 1; done; return 1
}
# The checks every scenario must pass: one charge, one outcome, one message.
charged_once() { # charged_once <label> <holdId> [injected eventId to leave out]
  local h=$2 skip=${3:-00000000-0000-0000-0000-000000000000}
  echo " $1:"
  check "saga and hold CONFIRMED" "$(q "select s.status||'/'||h.status from saga_state s join holds h on h.id=s.hold_id where s.hold_id='$h'")" "CONFIRMED/CONFIRMED"
  check "payments for the hold (charges)" "$(q "select count(*)||' '||string_agg(status,',') from payments where hold_id='$h'")" "1 SUCCEEDED"
  check "payment-requested events" "$(q "select count(*) from outbox where key='$h' and topic='payment-requested'")" 1
  check "payment result events from payment" "$(q "select count(*) from outbox where key='$h' and topic in ('payment-succeeded','payment-failed') and event_id<>'$skip'")" 1
  check "booking-confirmed events" "$(q "select count(*) from outbox where key='$h' and topic='booking-confirmed'")" 1
  check "booking rows" "$(q "select count(*) from bookings where hold_id='$h'")" 1
  check "seats sold" "$(q "select count(*) from tickets where hold_id='$h' and status='SOLD'")" 2
  check "messages to the user" "$(q "select string_agg(kind,',') from notifications_sent where hold_id='$h'")" CONFIRMED
}
SINCE=$(date -u +%Y-%m-%dT%H:%M:%SZ)
REPLAYED0=$(metric $PAY 'payment_requests_total{result="replayed"')

echo "== A. double-click Pay, then a second tab"
HA=$(book "$RUN-a"); note "hold $HA reserved"
CODES=$(for i in $(seq 1 10); do pay "$HA" "pay-$RUN-a" tok_visa & done; wait)
note "10 identical Pay requests at once: $(echo "$CODES" | sort | uniq -c | xargs)"
check "all 10 accepted (202)" "$(echo "$CODES" | grep -c 202)" 10
wait_final "$HA" 30 || note "A did not finish in 30s"
check "second tab, new key, after the first paid" "$(pay "$HA" "pay-$RUN-a-tab2" tok_visa)" 409
charged_once "A" "$HA"

echo "== B. the saga retries the charge"
HB=$(book "$RUN-b"); note "hold $HB reserved"
pay "$HB" "pay-$RUN-b" tok_visa >/dev/null
wait_final "$HB" 30 || note "B did not finish in 30s"
BODY=$(q "select json_build_object('holdId',hold_id,'userId',user_id,'amountCents',amount_cents,'paymentMethod',payment_method,'idempotencyKey',idempotency_key,'deadline',deadline) from payments where hold_id='$HB'")
CODES=$(for i in $(seq 1 10); do curl -s -o /dev/null -w '%{http_code}\n' -X POST $PAY/payments -H 'content-type: application/json' -d "$BODY" & done; wait)
note "10 identical charge requests at once (the saga's own request): $(echo "$CODES" | sort | uniq -c | xargs)"
check "all 10 answered with the existing payment (200)" "$(echo "$CODES" | grep -c 200)" 10
OTHER=$(echo "$BODY" | js "JSON.stringify({...o, idempotencyKey: o.idempotencyKey + '-other'})")
check "a charge with a different key for the same hold" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $PAY/payments -H 'content-type: application/json' -d "$OTHER")" 409
charged_once "B" "$HB"
# Racing FIRST charges: a brand-new hold id straight at the payment service (tok_slow so it stays PROCESSING; then cancelled).
HR=$(node -e "console.log(require('crypto').randomUUID())")
RB=$(node -e "console.log(JSON.stringify({holdId:'$HR',userId:'$RUN-race',amountCents:10000,paymentMethod:'tok_slow',idempotencyKey:'$HR:$RUN',deadline:new Date(Date.now()+60000).toISOString()}))")
CODES=$(for i in $(seq 1 10); do curl -s -o /dev/null -w '%{http_code}\n' -X POST $PAY/payments -H 'content-type: application/json' -d "$RB" & done; wait)
note "10 racing first charges for a new hold: $(echo "$CODES" | sort | uniq -c | xargs)"
check "exactly one created (202), the rest see it (200)" "$(echo "$CODES" | grep -c 202)/$(echo "$CODES" | grep -c 200)" "1/9"
check "payment rows for the new hold" "$(q "select count(*) from payments where hold_id='$HR'")" 1
curl -s -o /dev/null -X POST $PAY/payments/$HR/cancel
check "cancelled, nothing charged, no event" "$(q "select status from payments where hold_id='$HR'")/$(q "select count(*) from outbox where key='$HR'")" "CANCELLED/0"
REPLAYED=$(( $(metric $PAY 'payment_requests_total{result="replayed"') - REPLAYED0 ))   # read before D restarts payment

echo "== C. the payment result arrives twice"
HC=$(book "$RUN-c"); note "hold $HC reserved"
pay "$HC" "pay-$RUN-c" tok_visa >/dev/null
wait_final "$HC" 30 || note "C did not finish in 30s"
ORIG=$(q "select event_id from outbox where key='$HC' and topic='payment-succeeded'")
DUP_SKIPPED0=$(( $(metric localhost:3006 consumer_duplicates_skipped_total) + $(metric localhost:3008 consumer_duplicates_skipped_total) ))
# 1) same message again: the outbox publisher resends it (what happens after a publisher crash before marking it)
q "update outbox set published_at = null where event_id='$ORIG'" >/dev/null
# 2) a second callback: same content, new eventId (a provider that calls back twice)
INJ=$(q "insert into outbox (event_id, topic, key, payload) select gen_random_uuid(), topic, key, payload from outbox where event_id='$ORIG' returning event_id" | head -1)
note "resent payment-succeeded $ORIG and injected a second one $INJ"
for _ in $(seq 1 30); do
  [ "$(q "select count(*) from outbox where event_id in ('$ORIG','$INJ') and published_at is not null")" = 2 ] &&
  [ "$(q "select count(*) from processed_events where consumer='saga' and event_id='$INJ'")" = 1 ] && break; sleep 1
done
sleep 3
DUP_SKIPPED=$(( $(metric localhost:3006 consumer_duplicates_skipped_total) + $(metric localhost:3008 consumer_duplicates_skipped_total) - DUP_SKIPPED0 ))
check "both duplicates published to Kafka" "$(q "select count(*) from outbox where event_id in ('$ORIG','$INJ') and published_at is not null")" 2
check "same-eventId resend skipped by saga and notification (2 skips)" "$DUP_SKIPPED" 2
check "second callback handled by the saga as a no-op" "$(q "select count(*) from processed_events where consumer='saga' and event_id='$INJ'")" 1
charged_once "C" "$HC" "$INJ"

echo "== D. payment service killed mid-charge"
HD=$(book "$RUN-d"); note "hold $HD reserved"
pay "$HD" "pay-$RUN-d" tok_lateSuccess >/dev/null   # stays PROCESSING until just before its 60s deadline
for _ in $(seq 1 30); do [ "$(q "select status from payments where hold_id='$HD'")" = PROCESSING ] && break; sleep 1; done
note "payment is $(q "select status from payments where hold_id='$HD'"); docker kill payment"
docker kill $PAYC >/dev/null; sleep 5
docker start $PAYC >/dev/null
for _ in $(seq 1 30); do curl -sf -m 2 $PAY/healthz >/dev/null && break; sleep 1; done
note "payment restarted; waiting for the charge to finish (up to ~60s)"
wait_final "$HD" 120 || note "D did not finish in 120s"
charged_once "D" "$HD"

echo "== evidence"
note "payment: charge requests answered as replays (A to C): $REPLAYED"
note "saga log lines 'ignored' since start: $(docker logs --since "$SINCE" infra-saga-1 2>&1 | grep -c 'ignored')"
note "notification skipped as already sent / no message: $(metric localhost:3008 'notifications_skipped_total{reason="already_sent"') / $(metric localhost:3008 'notifications_skipped_total{reason="no_message"')"
[ $fail = 0 ] && echo "D3 RESULT: PASS" || echo "D3 RESULT: FAIL"
exit $fail
