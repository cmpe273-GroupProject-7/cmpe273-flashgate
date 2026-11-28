# Instana APM (#80)

- **Owner:** Thanzeel
- **What it adds:** the Instana host agent, plus `@instana/collector` loaded into every Node service. Instana then
  shows each service, its HTTP, Kafka, Redis and Postgres calls, end-to-end traces and a service map, next to our
  own Prometheus/Grafana.
- **Opt-in:** nothing changes until an agent key is configured. Without an agent the collector only logs
  "agent can neither be reached" once a minute, and the service runs normally.

## How it is wired

| Piece | Where |
|---|---|
| Collector dependency | `packages/common/package.json` (`@instana/collector`), so every service image has it |
| Collector loading | `NODE_OPTIONS=--import @instana/collector/esm-register.mjs` (our services are ES modules), set only in `docker-compose.instana.yml` |
| Service names in Instana | `INSTANA_SERVICE_NAME` = the service folder (`ingress` for all three replicas) |
| Host agent | `instana-agent` service (`icr.io/instana/agent`), host network, privileged, so it also sees the Docker host and every container |
| Service → agent | `INSTANA_AGENT_HOST=host.docker.internal` (mapped to the host by `extra_hosts`), port 42699 |
| AWS | `infra/aws/deploy.sh` adds this override when `/opt/flashgate/shared/.env` has `INSTANA_AGENT_KEY` |
| Test | `infra/test/instana.test.js`: every compose Node service is traced, and the key is never in a file |

## Turning it on (needs Thanzeel's Instana account)

1. **Sign up** for the Instana free trial from https://play-with.instana.io with your own account. Check the trial
   end date: it must still be active on **Nov 30** (demo recording and submission).
2. In the Instana UI open **Deploy Agent** (or *More > Agents > Install agents*) and choose **Docker**. Copy:
   - the **agent key**;
   - the **download key**, if one is shown;
   - the **endpoint host** (looks like `ingress-<x>-saas.instana.io`);
   - the **endpoint port** (usually `443`).
3. Put them on the AWS host, which is the only place they live:
   ```bash
   aws ssm start-session --target i-0f20183f3ad941c96 --region us-west-2   # or EC2 console > Connect > Session Manager
   sudo -i
   cat >> /opt/flashgate/shared/.env <<'ENV'
   INSTANA_AGENT_KEY=<agent key>
   INSTANA_DOWNLOAD_KEY=<download key, or leave empty>
   INSTANA_AGENT_ENDPOINT=<endpoint host>
   INSTANA_AGENT_ENDPOINT_PORT=443
   INSTANA_AGENT_ZONE=flashgate
   ENV
   ```
4. **Redeploy:** GitHub **Actions > Deploy > Run workflow** on `main`, or `bash infra/aws/release.sh` from a laptop.
   The deploy log prints `== Instana enabled`.
5. Within about 5 minutes the host and containers appear under **Infrastructure**, and the services appear under
   **Applications > Services**. Run a short sale (open the live site and buy a ticket, or a small k6 run), then
   take screenshots for the report: the service map, one booking trace (gateway → booking → inventory, then Kafka
   → saga → payment), and the infrastructure view of the host.

For a local run instead: copy `.env.example` to `infra/instana/.env`, fill it in, then
`docker compose -f infra/docker-compose.yml -f infra/instana/docker-compose.instana.yml --env-file infra/instana/.env up -d --build`.

## What to expect on the service map

- HTTP edges: gateway → booking → inventory, saga → payment, saga → inventory, and admission → Prometheus.
- Kafka: booking/payment/saga/inventory (through outbox-publisher) → saga, notification, projector.
- Ingress and admission never call each other. They meet in Redis (the queue), so Instana shows both of them
  talking to Redis, not an edge between them. That is the design, not a missing trace.

## Turning it off

Remove the `INSTANA_*` lines from `/opt/flashgate/shared/.env` and redeploy. `up --remove-orphans` then removes
the agent container, and the services start without the collector. The agent uses roughly 0.5–1 GB of the host's 8 GB.
