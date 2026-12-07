#!/usr/bin/env bash
# Run ON the AWS host (via SSM) to create a dedicated load-test event, so the
# demo event evt-demo-1 never sells out during a k6 run (#132).
#   cd /opt/flashgate/current && sudo bash loadtests/seed-aws-event.sh [EVENT_ID] [SEATS]
# Use a fresh EVENT_ID per run if you also want `npm run verify:load` (it needs one).
set -euo pipefail
EVENT_ID="${1:-evt-load-aws}"
SEATS="${2:-2000}"
case "$EVENT_ID" in (*[!A-Za-z0-9_-]*) echo "bad EVENT_ID" >&2; exit 1;; esac
case "$SEATS" in (''|*[!0-9]*) echo "bad SEATS" >&2; exit 1;; esac

docker compose -p flashgate exec -T postgres psql -U flashgate -d flashgate -v ON_ERROR_STOP=1 <<SQL
INSERT INTO events (id, name, venue, starts_at)
  VALUES ('$EVENT_ID', 'Load test ($EVENT_ID)', 'AWS', now() + interval '30 days')
  ON CONFLICT DO NOTHING;
INSERT INTO tickets (event_id, seat_label)
  SELECT '$EVENT_ID', 'GA-' || g FROM generate_series(1, $SEATS) g
  ON CONFLICT DO NOTHING;
SELECT event_id, count(*) AS seats FROM tickets WHERE event_id = '$EVENT_ID' GROUP BY event_id;
SQL
