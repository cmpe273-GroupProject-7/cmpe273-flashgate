# Metrics (v1)

Admission's backpressure signal. **booking** and **inventory** export these names; **admission** reads them
through the Prometheus HTTP API (`GET $PROMETHEUS_URL/api/v1/query`), so there is no direct call between the
services. Every metric carries the `service` label that `createApp()` already sets.

Use `createDbMetrics(registry)` from `@flashgate/common` so the names cannot drift.

## Exported by booking and inventory

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `db_query_duration_seconds` | histogram | `operation` | time per DB call (wrap each query or transaction) |
| `db_query_errors_total` | counter | `operation` | DB calls that threw (deadlock, timeout, pool exhausted, ...) |
| `db_inflight_queries` | gauge | none | DB calls started but not finished right now |

`operation` is a short fixed name such as `hold`, `confirm`, `release`, `reserve_txn`, `expire_batch`. Never put ids in labels.
`http_request_duration_seconds{service,method,route,status}` comes for free from `createApp()` and is used for the 5xx rate.

## Queries admission runs (every `BACKPRESSURE_POLL_SECONDS`, default 5)

| Signal | PromQL |
|---|---|
| DB p95 latency (s) | `histogram_quantile(0.95, sum by (le) (rate(db_query_duration_seconds_bucket{service=~"booking\|inventory"}[30s])))` |
| DB error rate (/s) | `sum(rate(db_query_errors_total{service=~"booking\|inventory"}[30s]))` |
| DB in-flight | `sum(db_inflight_queries{service=~"booking\|inventory"})` |
| Booking 5xx ratio | `sum(rate(http_request_duration_seconds_count{service="booking",status=~"5.."}[30s])) / sum(rate(http_request_duration_seconds_count{service="booking"}[30s]))` |

If Prometheus is unreachable or a query returns no data (e.g. before the first sale), admission keeps its last
rate and never raises it; it does not fall back to admitting at full speed.

## Exported by admission (for the dashboard)

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `admission_rate` | gauge | `event` | current admission rate in users/second (same value as `{evt:<eid>}:admit_rate`) |
| `admission_admitted_total` | counter | `event` | users moved from `:queue` to `:admitted` |
| `admission_inflight` | gauge | `event` | current bounded in-flight count (same value as `{evt:<eid>}:inflight`) |

Already exported by ingress: `queue_joins_total`, `queue_depth`.
