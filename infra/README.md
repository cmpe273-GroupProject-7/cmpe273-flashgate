# infra

- **Owner:** Thanzeel
- Docker Compose for the whole stack, the NGINX edge proxy (`nginx/`, see its README), Prometheus and Grafana.

## Run
```bash
npm run infra:up   # only Redis, Kafka, Postgres, Prometheus, Grafana (run your own service with npm run dev)
npm run up         # everything: data stores, proxy, 3 ingress replicas and all 10 other services
```

| UI | URL |
|---|---|
| Edge proxy (public entry) | http://localhost:8080 |
| Prometheus targets | http://localhost:9090/targets |
| Grafana (no login, opens on the overview) | http://localhost:3000 |
| Alertmanager (firing alerts) | http://localhost:9093 |

## Metrics (T5)
`prometheus/prometheus.yml` has **one job per service**, scraping `/metrics` every 5s. The three ingress replicas
are three targets of the `ingress` job, and `instance` is relabelled to the compose name (`ingress-1`, not
`ingress-1:3001`), so `up{job="ingress"}` shows each replica. Every series also carries the `service` label that
`createApp()` sets. Admission gets `PROMETHEUS_URL=http://prometheus:9090` for backpressure (T7, `contracts/metrics.md`).

Prometheus only scrapes the compose containers. A service started on the host with `npm run dev` is not scraped;
run it through compose (`docker compose -f infra/docker-compose.yml up -d --build <service>`) to see it in Grafana.

## Alerts (#79)
`prometheus/alerts.yml` holds the alert rules (service down, booking 5xx, DB slow, waiting room stalled, outbox lag,
stuck saga, ...). Prometheus sends firing alerts to `alertmanager`, which only shows them unless PagerDuty is
turned on. Setup and the full alert list: [`pagerduty/README.md`](pagerduty/README.md).

## Grafana
Provisioned on startup, nothing to click:
- `grafana/provisioning/datasources/prometheus.yml`: the Prometheus datasource, fixed `uid: prometheus`.
- `grafana/provisioning/dashboards/flashgate.yml`: loads every JSON in `grafana/dashboards/` into the **FlashGate** folder.
- `grafana/dashboards/flashgate-overview.json` (**FlashGate overview**, the home dashboard), filterable by event:
  - **Waiting room:** waiting now, admit rate, admitted/s, in-flight; queue depth vs admit rate; admitted vs target rate; joins/s by outcome; in-flight leases.
  - **Services:** targets up (one line per replica), HTTP req/s, p95 latency and 5xx ratio per service, memory.
  - **Backpressure inputs:** DB p95, DB errors/s and DB in-flight for booking + inventory, using the exact PromQL from
    `contracts/metrics.md`.

`queue_depth` is reported by every ingress replica that has seen a join for the event, so panels take `max by (event)`, not `sum`.

- `grafana/dashboards/flashgate-sale.json` (**FlashGate sale: backpressure, oversell, saga outcomes**, T8), linked from the overview:
  - **Sale at a glance:** waiting now, admit rate, DB p95, **oversold seats** (red above 0), sold / capacity, sagas in progress.
  - **Backpressure:** queue depth vs admit rate vs DB p95 on one chart (DB p95 on the right axis), admit rate vs
    booking 5xx ratio, DB in-flight and errors/s: all four signals with the exact PromQL from `contracts/metrics.md`.
  - **Correctness (Postgres):** per-event seats (capacity, available, held, sold) next to the oversell checks, holds
    by final state, confirmed bookings per minute.
  - **Saga outcomes:** outcomes/min by result (`saga_outcomes_total`), totals in the time range, anomalies (must be 0),
    oldest saga in progress, step errors, charges unsent, outbox lag.

### Oversell panels and the read-only Postgres datasource (T8)
No service exports an oversell metric, so the sale dashboard asks Postgres directly through
`grafana/provisioning/datasources/postgres.yml` (uid `postgres`). Grafana sends a panel's SQL in the query request,
so anyone who can open a dashboard (every anonymous visitor on AWS) can send any SQL that datasource's role may run.
The datasource therefore logs in as **`grafana_ro`**, which can only `SELECT` four aggregate views in the `grafana`
schema (`inventory`, `oversell`, `hold_outcomes`, `confirmed_bookings`: no user ids), with read-only transactions,
no temp tables, a 5 s statement timeout and 5 connections. The tables themselves are not granted.

`postgres/grafana-readonly.sql` creates the role and views. The one-shot `grafana-db-init` compose service runs it on
every `up` (it is safe to re-run), so an existing database such as the AWS volume gets it without a reset.
The password is `GRAFANA_DB_PASSWORD` (dev default `grafana-readonly-dev`; set it in the host `.env` for AWS).

`oversold` = seats on a CONFIRMED booking that are not SOLD to that booking (a seat sold twice shows up here, since
a ticket row points at one hold) + SOLD + HELD above capacity (the U7 check). It must stay 0. The table also shows
`sold twice` and `sold without booking` (a SOLD seat with no confirmed booking) to tell failures apart.

To change a dashboard: edit it in the UI, then **Share > Export > Save to file** and commit the JSON over the file
in `grafana/dashboards/`. UI edits are not saved across restarts. Keep `"uid": "prometheus"` on the datasource.

## Tests
`npm test -w @flashgate/infra` (no Docker needed) checks that the files agree with each other:
- every `services/*` folder has a compose entry, and every compose service has a Prometheus job scraping it on the
  `PORT` its `index.js` defaults to; Prometheus scrapes no host that compose doesn't define;
- the ingress job scrapes exactly the replicas in the NGINX upstream, and relabels them by name;
- compose mounts the Prometheus config, the Grafana provisioning and the dashboards folder at the provider's path, and gives admission `PROMETHEUS_URL`;
- every dashboard query uses a provisioned datasource (Prometheus, or the read-only Postgres one for SQL panels) and only metric names a service actually registers
  (`createApp()`, `createDbMetrics()`, and `name: '...'` in `services/*/src`), panels don't overlap, and the
  backpressure panels match `contracts/metrics.md` exactly; the sale dashboard has all four backpressure queries,
  an oversell panel and saga outcomes;
- SQL panels only read views granted to `grafana_ro`, and compose gives Grafana and `grafana-db-init` the same password.
  With Postgres and `psql` available (CI), it also runs the role script twice, runs every SQL panel as `grafana_ro`,
  checks the role cannot read tables, write or create anything (even after `SET default_transaction_read_only = off`),
  and seeds a seat sold twice to prove the oversell panel shows 1.

## Status
- [x] Compose: data stores, proxy, 3 ingress replicas, all services (`npm run up`)
- [x] Edge proxy, FIFO across replicas (T2)
- [x] Prometheus scrapes every service, per-replica ingress (T5)
- [x] Grafana datasource + FlashGate overview dashboard provisioned (T5)
- [x] Full backpressure dashboard: queue vs admit rate vs DB latency, oversell, saga outcomes (T8)
- [x] Prometheus alert rules + Alertmanager, PagerDuty receiver opt-in (#79)
