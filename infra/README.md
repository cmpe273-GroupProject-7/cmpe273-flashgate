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

## Metrics (T5)
`prometheus/prometheus.yml` has **one job per service**, scraping `/metrics` every 5s. The three ingress replicas
are three targets of the `ingress` job, and `instance` is relabelled to the compose name (`ingress-1`, not
`ingress-1:3001`), so `up{job="ingress"}` shows each replica. Every series also carries the `service` label that
`createApp()` sets. Admission gets `PROMETHEUS_URL=http://prometheus:9090` for backpressure (T7, `contracts/metrics.md`).

Prometheus only scrapes the compose containers. A service started on the host with `npm run dev` is not scraped;
run it through compose (`docker compose -f infra/docker-compose.yml up -d --build <service>`) to see it in Grafana.

## Grafana
Provisioned on startup, nothing to click:
- `grafana/provisioning/datasources/prometheus.yml`: the Prometheus datasource, fixed `uid: prometheus`.
- `grafana/provisioning/dashboards/flashgate.yml`: loads every JSON in `grafana/dashboards/` into the **FlashGate** folder.
- `grafana/dashboards/flashgate-overview.json` (**FlashGate overview**, the home dashboard), filterable by event:
  - **Waiting room:** waiting now, admit rate, admitted/s, in-flight; queue depth vs admit rate; admitted vs target rate; joins/s by outcome; in-flight leases.
  - **Services:** targets up (one line per replica), HTTP req/s, p95 latency and 5xx ratio per service, memory.
  - **Backpressure inputs:** DB p95, DB errors/s and DB in-flight for booking + inventory, using the exact PromQL from
    `contracts/metrics.md`. Empty until booking and inventory export `db_*` (J5). T8 builds the full backpressure dashboard on top.

`queue_depth` is reported by every ingress replica that has seen a join for the event, so panels take `max by (event)`, not `sum`.

To change a dashboard: edit it in the UI, then **Share > Export > Save to file** and commit the JSON over the file
in `grafana/dashboards/`. UI edits are not saved across restarts. Keep `"uid": "prometheus"` on the datasource.

## Tests
`npm test -w @flashgate/infra` (no Docker needed) checks that the files agree with each other:
- every `services/*` folder has a compose entry, and every compose service has a Prometheus job scraping it on the
  `PORT` its `index.js` defaults to; Prometheus scrapes no host that compose doesn't define;
- the ingress job scrapes exactly the replicas in the NGINX upstream, and relabels them by name;
- compose mounts the Prometheus config, the Grafana provisioning and the dashboards folder at the provider's path, and gives admission `PROMETHEUS_URL`;
- every dashboard query uses the provisioned datasource and only metric names a service actually registers
  (`createApp()`, `createDbMetrics()`, and `name: '...'` in `services/*/src`), panels don't overlap, and the
  backpressure panels match `contracts/metrics.md` exactly.

## Status
- [x] Compose: data stores, proxy, 3 ingress replicas, all services (`npm run up`)
- [x] Edge proxy, FIFO across replicas (T2)
- [x] Prometheus scrapes every service, per-replica ingress (T5)
- [x] Grafana datasource + FlashGate overview dashboard provisioned (T5)
- [ ] Full backpressure dashboard: queue vs admit rate vs DB latency, oversell, saga outcomes (T8)
