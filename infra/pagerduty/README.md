# PagerDuty alerting (#79)

- **Owner:** Thanzeel
- **What it adds:** Prometheus alert rules for FlashGate, an Alertmanager that groups them, and (opt-in) a
  PagerDuty receiver that opens an incident per alert group and resolves it when the alert clears.
- **Opt-in:** without a PagerDuty key, alerts still fire and show in Alertmanager (http://localhost:9093 in dev),
  but nothing is sent anywhere.

## How it is wired

```
services /metrics ──scrape──▶ Prometheus ──rules (prometheus/alerts.yml)──▶ Alertmanager ──Events API v2──▶ PagerDuty
```

| Piece | Where |
|---|---|
| Alert rules | `infra/prometheus/alerts.yml` (loaded through `rule_files` in `prometheus.yml`) |
| Alertmanager | `alertmanager` in `infra/docker-compose.yml`, default config `infra/alertmanager/alertmanager.yml` (no receiver) |
| PagerDuty receiver | `infra/alertmanager/alertmanager.pagerduty.yml`, switched on by `infra/pagerduty/docker-compose.pagerduty.yml` |
| Secret | `PAGERDUTY_ROUTING_KEY` in `/opt/flashgate/shared/.env` on the AWS host only; the container writes it to a file Alertmanager reads (`routing_key_file`) |
| AWS | `infra/aws/deploy.sh` adds the override when the host `.env` has `PAGERDUTY_ROUTING_KEY` |
| Test alert | `infra/pagerduty/test-alert.sh` |
| Checks | `infra/test/alerting.test.js`: every rule has a severity and summary, only uses exported metrics, and the key is never in git |

## The alerts

| Alert | Fires when | Severity |
|---|---|---|
| `ServiceDown` | any service fails its scrape for 1 min | critical |
| `AllIngressReplicasDown` | all 3 ingress replicas are down for 30 s (nobody can join) | critical |
| `BookingHighErrorRate` | > 5% of booking requests are 5xx for 2 min | critical |
| `GatewayUpstreamErrors` | gateway cannot reach booking (> 1 error/s for 2 min) | critical |
| `AdmissionTokensRejected` | > 50% of reserve token checks fail (`invalid_token`/`token_expired`) for 2 min, usually an `ADMISSION_SECRET` mismatch | critical |
| `DatabaseSlow` | booking/inventory DB p95 > 500 ms for 2 min (admission is already throttling) | warning |
| `DatabaseErrors` | DB calls failing > 0.5/s for 2 min | warning |
| `WaitingRoomStalled` | users are queued but nobody was admitted for 5 min | critical |
| `OutboxLagging` | oldest unpublished outbox row > 30 s old | critical |
| `OutboxRowsSetAside` | outbox rows that can never be published | warning |
| `SagaStuck` | a booking has waited on payment > 5 min | critical |
| `PaymentServiceNotAcceptingCharges` | charges queued but payment does not accept them for 2 min | critical |
| `SagaAnomaly` | the saga recorded an `anomaly` outcome | critical |

The booking path alerts (`BookingHighErrorRate` to `DatabaseErrors`) carry a `runbook_url` to
`docs/runbooks/booking-path.md`; PagerDuty shows it in the incident's details as `runbook`. Rule changes can be
unit-tested with promtool: see the header of `infra/prometheus/alerts.test.yml`.

The oversell check is defined in Postgres (the sale dashboard's view `grafana.oversell`); the saga reads it and exports
`oversold_seats`, so `OversellDetected` pages on any oversold seat (#118). `SagaAnomaly` is the other signal that
something did not reconcile.

## Turning it on (needs a PagerDuty account)

1. **Sign up** for a free PagerDuty account (pagerduty.com > *Try for free*, or the free plan). Any team member
   can own it; put the on-call user's phone in their profile if you want SMS/push.
2. **Create a service:** *Services > Service Directory > + New Service*, name it `FlashGate`, keep the default
   escalation policy. On the *Integrations* step pick **Events API V2** and finish.
3. Open the service's **Integrations** tab and copy the **Integration Key** (32 characters). This is the routing key.
4. Put it on the AWS host, which is the only place it lives:
   ```bash
   aws ssm start-session --target i-0f20183f3ad941c96 --region us-west-2 --profile flashgate
   sudo -i
   echo 'PAGERDUTY_ROUTING_KEY=<integration key>' >> /opt/flashgate/shared/.env
   ```
5. **Redeploy:** GitHub **Actions > Deploy > Run workflow** on `main`, or `bash infra/aws/release.sh`. The deploy
   log prints `== PagerDuty alerting enabled`.
6. **Prove it:** on the host run `bash /opt/flashgate/current/infra/pagerduty/test-alert.sh`. An incident
   *FlashGate test alert: PagerDuty wiring works* opens within ~15 s. Resolve it with `... test-alert.sh resolve`.
7. **Real alert for the report/demo:** `docker compose -p flashgate stop payment` on the host. After about a minute
   PagerDuty opens `ServiceDown: payment ... is down`. `docker compose -p flashgate start payment` and the
   incident resolves by itself (`send_resolved: true`). Take screenshots of both.

Locally: `PAGERDUTY_ROUTING_KEY=<key> docker compose -f infra/docker-compose.yml -f infra/pagerduty/docker-compose.pagerduty.yml up -d`.

## Turning it off

Remove the `PAGERDUTY_ROUTING_KEY` line from `/opt/flashgate/shared/.env` and redeploy. Alertmanager goes back to
the no-receiver config.
