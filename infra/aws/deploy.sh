#!/usr/bin/env bash
# Runs ON the AWS host (as root, through SSM; see release.sh). Builds and (re)starts the stack from the
# release folder this script lives in, then points /opt/flashgate/current at it.
set -euo pipefail

# pwd -P resolves symlinks, so running it as /opt/flashgate/current/infra/aws/deploy.sh still finds the real release
# folder. With a plain pwd, RELEASE would be /opt/flashgate/current and the `ln -sfn` below would point that link at
# itself ("too many levels of symbolic links").
RELEASE=$(cd "$(dirname "$0")/../.." && pwd -P)
SHARED=/opt/flashgate/shared
ENV_FILE=$SHARED/.env
mkdir -p "$SHARED"

# Secrets are generated once on the host and never leave it (not in git, not in CI).
if [ ! -f "$ENV_FILE" ]; then
  umask 077
  {
    echo "ADMISSION_SECRET=$(openssl rand -hex 32)"
    echo "GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 12)"
  } > "$ENV_FILE"
fi
# Added with sign-in (#77): hosts whose .env predates it get a session secret on their next deploy. Generated
# once and kept, so a redeploy does not sign everybody out.
if ! grep -q '^SESSION_SECRET=.' "$ENV_FILE"; then
  echo "SESSION_SECRET=$(openssl rand -hex 32)" >> "$ENV_FILE"
fi

# Public address: CUSTOM_DOMAIN from .env if set (its DNS must point at the Elastic IP), else <ip>.sslip.io.
CUSTOM_DOMAIN=$(sed -n 's/^CUSTOM_DOMAIN=//p' "$ENV_FILE")
if [ -n "$CUSTOM_DOMAIN" ]; then
  SITE_ADDRESS=$CUSTOM_DOMAIN
else
  IMDS_TOKEN=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')
  PUBLIC_IP=$(curl -fsS -H "X-aws-ec2-metadata-token: $IMDS_TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4)
  SITE_ADDRESS="${PUBLIC_IP//./-}.sslip.io"
fi
sed -i '/^SITE_ADDRESS=/d' "$ENV_FILE"
echo "SITE_ADDRESS=$SITE_ADDRESS" >> "$ENV_FILE"

# Instana (#80) is opt-in: once INSTANA_AGENT_KEY is in the host .env, run the agent and trace every service.
COMPOSE_FILES=(-f "$RELEASE/infra/docker-compose.yml" -f "$RELEASE/infra/aws/docker-compose.aws.yml")
if grep -q '^INSTANA_AGENT_KEY=.' "$ENV_FILE"; then
  COMPOSE_FILES+=(-f "$RELEASE/infra/instana/docker-compose.instana.yml")
  echo "== Instana enabled"
fi
# PagerDuty (#79) is opt-in the same way: PAGERDUTY_ROUTING_KEY in the host .env makes Alertmanager page it.
if grep -q '^PAGERDUTY_ROUTING_KEY=.' "$ENV_FILE"; then
  COMPOSE_FILES+=(-f "$RELEASE/infra/pagerduty/docker-compose.pagerduty.yml")
  echo "== PagerDuty alerting enabled"
fi
dc() {
  docker compose -p flashgate --env-file "$ENV_FILE" "${COMPOSE_FILES[@]}" "$@"
}

# Quiet pulls/builds: SSM keeps only ~24 KB of output, which progress bars would fill before the result line.
echo "== pulling"
dc pull --quiet --ignore-buildable
echo "== building $(basename "$RELEASE")"
dc build --quiet
echo "== starting"
dc up -d --remove-orphans
ln -sfn "$RELEASE" /opt/flashgate/current

# Demo events (#166). The AWS database outlives releases, so initdb never re-runs schema.sql or seed-events.sql there:
# apply the (idempotent) seed on every deploy, then restart the projector so the events list it caches in Redis
# includes them. A failure here only warns: it must never take the site down.
echo "== seeding events"
seeded=
for _ in $(seq 1 30); do
  if dc exec -T postgres psql -U flashgate -d flashgate -tAc "SELECT 1 FROM events WHERE id = 'evt-demo-1'" 2>/dev/null | grep -q 1; then
    if dc exec -T postgres psql -q -U flashgate -d flashgate -v ON_ERROR_STOP=1 < "$RELEASE/contracts/db/seed-events.sql" \
       && dc restart projector >/dev/null; then
      seeded=1
    fi
    break
  fi
  sleep 2
done
[ -n "$seeded" ] || echo "!! event seed was not applied; the site still runs with the events it had" >&2

echo "== waiting for https://$SITE_ADDRESS"
ok=
for _ in $(seq 1 60); do
  if curl -fsS --max-time 5 --resolve "$SITE_ADDRESS:443:127.0.0.1" "https://$SITE_ADDRESS/healthz" >/dev/null 2>&1 \
     && curl -fsS --max-time 5 --resolve "$SITE_ADDRESS:443:127.0.0.1" "https://$SITE_ADDRESS/events" >/dev/null 2>&1; then
    ok=1; break
  fi
  sleep 5
done
dc ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}'

# Keep the three newest releases and drop dangling images so the disk does not fill up across deploys.
ls -1dt /opt/flashgate/releases/*/ 2>/dev/null | tail -n +4 | xargs -r rm -rf
docker image prune -f >/dev/null
docker builder prune -f --filter until=72h >/dev/null

if [ -z "$ok" ]; then
  echo "!! https://$SITE_ADDRESS did not answer /healthz and /events within 5 minutes" >&2
  dc logs --tail 30 caddy proxy query >&2 || true
  exit 1
fi
echo "== live at https://$SITE_ADDRESS (Grafana: https://$SITE_ADDRESS/grafana/)"
