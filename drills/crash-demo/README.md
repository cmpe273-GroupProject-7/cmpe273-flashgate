# Crash demo: how we know it's healthy, and what happens when something crashes (#133)

- **Owner:** Thanzeel
- **Script:** `drills/crash-demo/demo.sh` (about 2 to 3 minutes, exit code 0 = every check passed)
- **Runs on:** the AWS host (SSM shell) or a laptop with `npm run up`. Needs only Docker: it talks to Prometheus,
  Alertmanager and booking from inside their containers, so no ports are opened and sign-in (`AUTH_REQUIRED`)
  does not matter.

## What it shows

A container crash is **seen**, **alerted on** and **survived**, with no lost or double-charged booking:

| Time after the crash | What happens | Where to point |
|---|---|---|
| 0 s | `docker stop payment` | the terminal |
| ~5 s | Prometheus can't scrape `payment` (scrape every 5 s) | Grafana overview, top row: **Services down = 1**, "Targets up" line drops to 0 |
| ~5 s | `ServiceDown` is **pending** (it waits out its `for: 1m`) | Grafana **Active alerts** table, orange row |
| ~65 s | `ServiceDown` **firing** | **Firing alerts = 1**, red row, red marker on every graph |
| ~75 s | Alertmanager sends it after `group_wait: 10s` | PagerDuty incident `payment (payment) is down` (only if the host has `PAGERDUTY_ROUTING_KEY`) |
| during | a booking paid while payment is down **waits in `PAYMENT_PENDING`**: not failed, seat not released, nobody charged | script output |
| restart | `docker start payment` | |
| +5 to 30 s | the saga retries the charge by itself (backoff caps at 30 s): booking **CONFIRMED** | script output |
| +5 s | `ServiceDown` resolved; Alertmanager sends `resolved`, PagerDuty closes the incident | Grafana table empty, PagerDuty "Resolved" |

Why the booking survives: the payment deadline only starts once payment *accepts* the charge, and the saga retries
an unreachable payment service forever (up to `SAGA_MAX_CHARGE_AGE_MS`, 15 min). An outage is ours, not the user's
(`services/saga/src/saga.js`).

## Before the demo (once)

1. PagerDuty: put `PAGERDUTY_ROUTING_KEY` in `/opt/flashgate/shared/.env` and redeploy (`infra/pagerduty/README.md`).
   The script's first line says `alerts go to: pagerduty` when it is on. Without it the demo still works; the alert
   shows in Grafana and Alertmanager only.
2. Open Grafana: `https://54-190-117-8.sslip.io/grafana/` -> **FlashGate overview**. Time range "Last 15 minutes",
   refresh 5 s. Open the PagerDuty web app (or phone app) next to it.
3. Open a host shell: `aws ssm start-session --target <InstanceId> --profile flashgate` (`infra/aws/README.md`), then
   `cd /opt/flashgate/current`.

## Run it

```bash
sudo bash drills/crash-demo/demo.sh          # on the AWS host (compose project "flashgate" is found by itself)
bash drills/crash-demo/demo.sh               # on a laptop after `npm run up` (project "infra")
```

The script stops after the alert has fired and asks you to press Enter. That is the moment to show the Grafana
table and the PagerDuty incident. Press Enter and it restarts payment and checks the recovery. If you press Ctrl-C
at any point it starts payment again first.

Options: `SERVICE=saga` (any compose service; the booking check only runs for payment), `EVENT_ID` (default
`evt-demo-1`, needs one free seat), `HOLD=20` (restart after 20 s instead of waiting for Enter), `PROBE=0` (skip the
booking), `PROJECT` (compose project name).

## Expected output (shape)

```
== FlashGate crash demo: stop 'payment' (compose project 'flashgate')
   alerts go to: pagerduty
  PASS  baseline: payment is up (1)
== 1. crash
  t=  0s  docker stop payment
  t=  1s  booking 6c0f...: seat reserved, Pay -> HTTP 202 PAYMENT_PENDING (accepted while payment is down)
== 2. detection (Grafana: 'Services down' and 'Active alerts' at the top of the FlashGate overview)
  t=  5s  Prometheus: up{job="payment"} = 0  -> Grafana 'Services down' = 1
  t= 10s  ServiceDown pending (waits out its 1 minute 'for:')
  t= 70s  ServiceDown FIRING -> sent to Alertmanager
  t= 70s  Alertmanager has it; it notifies after group_wait (10 s) -> pagerduty
  t= 70s  booking 6c0f... is PAYMENT_PENDING (waiting for payment, seat still held, nobody charged twice)
  ...
== 3. recovery
  t=  0s  docker start payment
  t=  6s  Prometheus: payment up again
  t= 12s  booking 6c0f... CONFIRMED (the saga retried the charge by itself)
  t= 12s  ServiceDown resolved -> Alertmanager sends 'resolved' (PagerDuty closes the incident)
CRASH DEMO RESULT: PASS
```

## Talking points (about 5 minutes, issue #133)

1. **Healthy baseline:** overview dashboard, Alerts row all green, "Targets up" all 1, p95 flat.
2. **Load (optional):** a small k6 run (#132); "Waiting now" climbs, "Admitted / s" holds near the admit rate.
3. **Crash:** run the script. Point at *Services down* (seconds), the *Active alerts* row going orange then red,
   the red alert marker on the graphs, and the PagerDuty incident.
4. **No harm done:** the booking paid during the outage is `PAYMENT_PENDING`, then `CONFIRMED` after the restart.
5. **Evidence:** drills D1 to D4 (`drills/d*/README.md`, all PASS), the 20 rules in `infra/prometheus/alerts.yml`,
   and the runbooks in `docs/runbooks/` (linked from the Active alerts panel).

Screenshots for the report go in `docs/screenshots/` (Grafana with the alert firing, the PagerDuty incident).
