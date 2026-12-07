#!/usr/bin/env bash
# One-command k6 runs against the deployed AWS stack (#132). Run from a laptop,
# never from the EC2 host (the load generator would steal the server's CPU).
#
#   bash loadtests/aws.sh smoke            # 1 user, full purchase flow
#   bash loadtests/aws.sh full  [VUS]      # full flow, default 200 users
#   bash loadtests/aws.sh queue [VUS]      # waiting room only, default 2000 users
#
# Env overrides: SITE (default https://54-190-117-8.sslip.io; use
# https://flashgate.duckdns.org once #140 is live), EVENT_ID (default evt-load-aws).
# Admission is throttled at 10 users/s by design, so the timeout is set to
# VUS/10 + 60 s; a shorter one makes healthy users "fail" the threshold.
set -euo pipefail
cd "$(dirname "$0")/.."

MODE="${1:-smoke}"
SITE="${SITE:-https://54-190-117-8.sslip.io}"
SITE="${SITE%/}"
EVENT_ID="${EVENT_ID:-evt-load-aws}"
mkdir -p loadtests/results
STAMP="$(date +%Y%m%d-%H%M%S)"

case "$MODE" in
  smoke) VUS=1 ;;
  full)  VUS="${2:-200}" ;;
  queue) VUS="${2:-2000}" ;;
  *) echo "usage: $0 smoke|full [VUS]|queue [VUS]" >&2; exit 1 ;;
esac
TIMEOUT=$(( VUS / 10 + 60 ))
OUT="loadtests/results/aws-$MODE-$VUS-$STAMP.json"

echo "== $MODE: $VUS users on $SITE, event $EVENT_ID, timeout ${TIMEOUT}s"
echo "== watch: $SITE/grafana/  (FlashGate overview / sale dashboards)"
if [ "$MODE" = queue ]; then
  k6 run --summary-export "$OUT" \
    -e BASE_URL="$SITE" -e EVENT_ID="$EVENT_ID" -e VUS="$VUS" -e RAMP="${RAMP:-30s}" \
    -e TIMEOUT_SECONDS="$TIMEOUT" loadtests/flash-sale.js
else
  k6 run --summary-export "$OUT" \
    -e INGRESS_URL="$SITE" -e GATEWAY_URL="$SITE" -e EVENT_ID="$EVENT_ID" -e VUS="$VUS" \
    -e TIMEOUT_SECONDS="$TIMEOUT" -e CONFIRM_TIMEOUT_SECONDS="${CONFIRM_TIMEOUT_SECONDS:-30}" \
    loadtests/full-flash-sale.js
fi
echo "== summary saved to $OUT"
