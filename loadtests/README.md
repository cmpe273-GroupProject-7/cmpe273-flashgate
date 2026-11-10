# loadtests (Owner: Ushasri)

k6 scripts for flash-sale simulation. Planned scripts:
- `flash-sale.js` - N virtual users join the queue and wait for admission.
- `verify.js` (or SQL) - assert no oversell and admission order == join order.
Results go in `loadtests/results/` (git-ignored); keep summary numbers in `docs/`.

## U3 - Waiting-room load test

Run from the repository root:

    k6 run loadtests/flash-sale.js

Custom configuration example:

    k6 run -e VUS=50 -e RAMP=10s -e BASE_URL=http://localhost:8080 -e EVENT_ID=k6-demo-event loadtests/flash-sale.js

Configuration:
- VUS: simulated users (default 5)
- RAMP: staggered join period (default 5s)
- BASE_URL: edge proxy URL (default http://localhost:8080)
- EVENT_ID: test event (default k6-demo-event)
- POLL_SECONDS: status polling interval (default 1)
- TIMEOUT_SECONDS: admission timeout (default 30)

Each user joins once and polls /queue/status until admitted, expired, or timed out.

Metrics:
- queue_join_latency_ms: join request duration
- queue_time_to_admit_ms: time from join start until admission is observed
- queue_admitted_users: successful admissions
- queue_failed_users: unsuccessful attempts

Scope: waiting-room admission only; reservation, payment, and oversell verification are future work.
