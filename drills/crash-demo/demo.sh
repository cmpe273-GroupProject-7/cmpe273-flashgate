#!/usr/bin/env bash
# Live crash demo (#133): stop one service, watch FlashGate notice it, bring it back, show nothing was lost.
# Run it on the AWS host (SSM shell) or on a laptop running `npm run up`. How to present it: drills/crash-demo/README.md.
#
#   1. stop $SERVICE (default payment) with `docker stop`, like a crashed container
#   2. (payment only) start one booking while payment is down: it must wait in PAYMENT_PENDING, not fail or release
#   3. print the timeline as it happens: Prometheus sees the target down -> ServiceDown pending -> FIRING ->
#      Alertmanager has it (and pages PagerDuty when the host has PAGERDUTY_ROUTING_KEY)
#   4. wait for Enter (show Grafana / PagerDuty meanwhile), then `docker start` the service
#   5. check it recovers: target up, the booking CONFIRMED, ServiceDown resolved
#
# Exit 0 = every check passed. If the script is stopped early it always starts the service again.
# Env: SERVICE (payment), PROJECT (compose project; default: flashgate if it exists, else infra),
#      EVENT_ID (evt-demo-1; needs one free seat), PROBE (1 for payment, else 0: the booking check),
#      HOLD (prompt = wait for Enter before restarting; or a number of seconds), ALERT_TIMEOUT (150 s).
set -u
SERVICE=${SERVICE:-payment}
EVENT_ID=${EVENT_ID:-evt-demo-1}
HOLD=${HOLD:-prompt}
ALERT_TIMEOUT=${ALERT_TIMEOUT:-150}
PROBE=${PROBE:-$([ "$SERVICE" = payment ] && echo 1 || echo 0)}

projects() { docker ps -a --format '{{.Label "com.docker.compose.project"}}' | sort -u; }
if [ -z "${PROJECT:-}" ]; then
  if projects | grep -qx flashgate; then PROJECT=flashgate; else PROJECT=infra; fi
fi
# Container id of a compose service in $PROJECT (also finds stopped ones).
cid() { docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$1" | head -1; }
PROM=$(cid prometheus) AM=$(cid alertmanager) TARGET=$(cid "$SERVICE") BOOKING=$(cid booking)
for v in PROM AM TARGET; do
  [ -n "${!v}" ] || { echo "no container for ${v,,} in compose project '$PROJECT' (set PROJECT=...; projects: $(projects | paste -sd' '))"; exit 2; }
done
[ "$PROBE" = 1 ] && [ -z "$BOOKING" ] && { echo "no booking container; run with PROBE=0"; exit 2; }

T0=$(date +%s)
say() { printf '  t=%3ss  %s\n' "$(( $(date +%s) - T0 ))" "$*"; }
fail=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1 ($2)"; else echo "  FAIL  $1: got '$2', want '$3'"; fail=1; fi; }

# Prometheus instant query from inside its container (no public port on the host). POST so PromQL needs no URL encoding.
promql() { docker exec "$PROM" wget -qO- --post-data "query=$1" http://localhost:9090/api/v1/query 2>/dev/null; }
up_value() { promql "up{job=\"$SERVICE\"}" | grep -o '"value":\[[^]]*\]' | grep -o '"[01]"' | tr -d '"' | sort | head -1; }
# pending | firing | (empty)
alert_state() { promql "ALERTS{alertname=\"ServiceDown\",job=\"$SERVICE\"}" | grep -o '"alertstate":"[a-z]*"' | cut -d'"' -f4 | sort | tail -1; }
am_has_alert() { docker exec "$AM" amtool --alertmanager.url=http://localhost:9093 alert query alertname=ServiceDown "job=$SERVICE" 2>/dev/null | grep -q ServiceDown; }
receiver() { docker exec "$AM" amtool --alertmanager.url=http://localhost:9093 config show 2>/dev/null | grep -q pagerduty_configs && echo pagerduty || echo "none (no PAGERDUTY_ROUTING_KEY on this host: alerts show in Grafana and Alertmanager only)"; }

# Booking calls go straight to the booking service inside the network (no waiting room, no sign-in), so the
# probe works whatever AUTH_REQUIRED is. It is one real booking of one seat, paid with the test card tok_visa.
booking() { # booking <method> <path> [json body] -> prints "<http> <holdId> <status>" ("-" when missing)
  docker exec "$BOOKING" node -e '
    const [m, p, b, key] = process.argv.slice(1);
    fetch("http://localhost:3004" + p, { method: m, body: b || undefined,
      headers: { "content-type": "application/json", "idempotency-key": key } })
      .then(async (r) => { const o = await r.json().catch(() => ({})); console.log(r.status, o.holdId ?? "-", o.status ?? o.error ?? "-"); })
      .catch(() => console.log("0 - unreachable"));' "$1" "$2" "${3:-}" "crash-demo-$T0"
}
col() { awk -v n="$1" '{print $n}'; } # col <n>: field n of booking()'s answer

restarted=0
restart() { [ $restarted = 1 ] && return; restarted=1; docker start "$TARGET" >/dev/null && say "docker start $SERVICE"; }
trap 'echo; echo "interrupted: starting $SERVICE again"; restart; exit 130' INT TERM

echo "== FlashGate crash demo: stop '$SERVICE' (compose project '$PROJECT')"
echo "   alerts go to: $(receiver)"
before=$(up_value)
check "baseline: $SERVICE is up" "$before" 1
[ "$before" = 1 ] || { echo "start from a healthy stack"; exit 1; }
[ -z "$(alert_state)" ] || { echo "ServiceDown for $SERVICE is already active; wait for it to clear"; exit 1; }

echo "== 1. crash"
T0=$(date +%s)
docker stop "$TARGET" >/dev/null && say "docker stop $SERVICE"

HOLD_ID=""
if [ "$PROBE" = 1 ]; then
  user="crash-demo-$T0"
  r=$(booking POST /bookings/reserve "{\"eventId\":\"$EVENT_ID\",\"userId\":\"$user\",\"quantity\":1}")
  HOLD_ID=$(echo "$r" | col 2); [ "$HOLD_ID" = - ] && HOLD_ID=""
  if [ -n "$HOLD_ID" ]; then
    p=$(booking POST "/bookings/$HOLD_ID/pay" '{"paymentMethod":"tok_visa"}')
    say "booking $HOLD_ID: seat reserved, Pay -> HTTP $(echo "$p" | col 1) $(echo "$p" | col 3) (accepted while payment is down)"
  else
    say "WARN could not reserve a seat on $EVENT_ID ($r); skipping the booking check (set EVENT_ID)"
  fi
fi

echo "== 2. detection (Grafana: 'Services down' and 'Active alerts' at the top of the FlashGate overview)"
seen_down=0 seen_pending=0 seen_firing=0 seen_am=0
for _ in $(seq 1 $(( ALERT_TIMEOUT / 2 ))); do
  [ $seen_down = 0 ] && [ "$(up_value)" = 0 ] && { seen_down=1; say "Prometheus: up{job=\"$SERVICE\"} = 0  -> Grafana 'Services down' = 1"; }
  s=$(alert_state)
  [ $seen_pending = 0 ] && [ -n "$s" ] && { seen_pending=1; say "ServiceDown pending (waits out its 1 minute 'for:')"; }
  [ $seen_firing = 0 ] && [ "$s" = firing ] && { seen_firing=1; say "ServiceDown FIRING -> sent to Alertmanager"; }
  [ $seen_firing = 1 ] && am_has_alert && { seen_am=1; say "Alertmanager has it; it notifies after group_wait (10 s) -> $(receiver | cut -d' ' -f1)"; break; }
  sleep 2
done
if [ -n "$HOLD_ID" ]; then
  st=$(booking GET "/bookings/$HOLD_ID" | col 3)
  say "booking $HOLD_ID is $st (waiting for payment, seat still held, nobody charged twice)"
  check "booking waits while payment is down" "$st" PAYMENT_PENDING
fi
check "Prometheus saw $SERVICE down" $seen_down 1
check "ServiceDown fired" $seen_firing 1
check "Alertmanager received ServiceDown" $seen_am 1

echo "== 3. recovery"
if [ "$HOLD" = prompt ]; then
  read -r -p "   Show the Grafana panel / PagerDuty incident now. Press Enter to start $SERVICE again... " _ </dev/tty
else
  sleep "$HOLD"
fi
T0=$(date +%s)
restart
back=0 confirmed=0 cleared=0
[ -z "$HOLD_ID" ] && confirmed=skip
for _ in $(seq 1 60); do
  [ $back = 0 ] && [ "$(up_value)" = 1 ] && { back=1; say "Prometheus: $SERVICE up again"; }
  if [ "$confirmed" = 0 ]; then
    st=$(booking GET "/bookings/$HOLD_ID" | col 3)
    [ "$st" = CONFIRMED ] && { confirmed=1; say "booking $HOLD_ID CONFIRMED (the saga retried the charge by itself)"; }
    [ "$st" = RELEASED ] && { confirmed=released; say "booking $HOLD_ID RELEASED"; }
  fi
  [ $cleared = 0 ] && [ $back = 1 ] && [ -z "$(alert_state)" ] && { cleared=1; say "ServiceDown resolved -> Alertmanager sends 'resolved' (PagerDuty closes the incident)"; }
  [ $back = 1 ] && [ $cleared = 1 ] && [ "$confirmed" != 0 ] && break
  sleep 2
done
check "$SERVICE back up" $back 1
check "ServiceDown resolved" $cleared 1
[ -n "$HOLD_ID" ] && check "the booking made during the outage is CONFIRMED" "$confirmed" 1

echo
[ $fail = 0 ] && echo "CRASH DEMO RESULT: PASS" || echo "CRASH DEMO RESULT: FAIL"
exit $fail
