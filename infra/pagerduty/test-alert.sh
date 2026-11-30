#!/usr/bin/env bash
# Fires a fake critical alert through Alertmanager so you can see a PagerDuty incident without breaking
# anything (#79). Run on the AWS host as root (or locally, with the PagerDuty override up):
#   bash /opt/flashgate/current/infra/pagerduty/test-alert.sh          # fire
#   bash /opt/flashgate/current/infra/pagerduty/test-alert.sh resolve  # resolve it again
set -euo pipefail
ENDS=""
if [ "${1:-}" = "resolve" ]; then ENDS="--end=$(date -u +%Y-%m-%dT%H:%M:%SZ)"; fi
AM=$(docker ps --filter 'label=com.docker.compose.service=alertmanager' --format '{{.Names}}' | head -1)
[ -n "$AM" ] || { echo "no alertmanager container is running" >&2; exit 1; }
docker exec "$AM" amtool --alertmanager.url=http://localhost:9093 alert add FlashGateTestAlert \
  severity=critical job=pagerduty-test instance=manual \
  --annotation=summary="FlashGate test alert: PagerDuty wiring works" \
  --annotation=description="Sent by infra/pagerduty/test-alert.sh. Safe to resolve." $ENDS
echo "sent ${1:-fire}; PagerDuty should show it within ~15 seconds (group_wait is 10s)"
