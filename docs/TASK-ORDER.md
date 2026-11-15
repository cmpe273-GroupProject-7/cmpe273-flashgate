# FlashGate task order and ownership

_Last updated: Oct 27, 2026_

Team 7: **Thanzeel** (lead), **Juilee**, **Sukruti**, **Ushasri**. Owners follow [`PLAN.md`](PLAN.md). Final demo **Mon Dec 7**.

## Where we are

- **Done (PR #1):** monorepo, 11 service stubs serving `/healthz` + `/metrics`, `packages/common`, contracts v1 drafts (token, Redis keys, OpenAPI, Kafka events, DB schema), docker compose (Redis, Kafka, Postgres, Prometheus, Grafana), CI.
- **Done (PR #2):** `ingress` is feature-complete for one node: atomic Lua sequencer + Sorted Set FIFO, `/queue/join`, `/queue/status`, `/queue/stream` (SSE), metrics, 13 tests incl. 500 concurrent joins. CI runs Redis.
- **Not started:** everything else (admission, gateway, booking, inventory, outbox, saga, payment, notification, query, projector, frontend, load tests, proxy, dashboards).

Thanzeel's slice is about a week ahead; Juilee's slice is on the critical path. The plan below uses that slack.

## How to read the task IDs

`T` = Thanzeel, `J` = Juilee, `S` = Sukruti, `U` = Ushasri, `X` = shared. **Needs** lists what must be merged before the task can start. "Stub OK" means you can start against the contract with a mock and swap in the real thing at integration.

## The critical path

Contracts frozen (X1) → inventory holds (J1) → booking reserve + outbox row (J3) → outbox publisher (S1) → saga (S5) → end-to-end in compose (X5) → full k6 run (U8) → report and rehearsal.

Any slip here moves the demo. Everything else can run in parallel around it.

## Phase 0: Unblock everyone (now → Sun Nov 1, M0)

All of these run in parallel. Nobody should start cross-slice code until X1 is merged.

| ID | Task | Owner | Needs |
| --- | --- | --- | --- |
| X1 | **Review and freeze contracts v1.** Each owner signs off on the files they produce or consume (see table in `contracts/README.md`). Resolve the two open questions below in this PR. | Thanzeel drives, all review | nothing |
| X2 | Everyone runs `npm install`, `npm run infra:up`, and their own services' `/healthz`; tick "Skeleton running" in each service README | each person | nothing |
| X3 | Create a GitHub Projects board with the task IDs from this doc | Thanzeel | nothing |
| X4 | Add shared helpers to `packages/common`: Postgres pool (Juilee), Kafka producer/consumer wrapper (Sukruti) | Juilee, Sukruti | nothing |

**Open contract questions to settle in X1** (resolved as suggested below; see `contracts/README.md` "v1 decisions"):

1. **What triggers payment?** `POST /bookings/{holdId}/pay` exists, but no event tells the saga the user paid. Suggest adding a `payment-requested` event (booking writes it to the outbox when `/pay` is called; saga consumes it and calls payment). Owners: Juilee + Sukruti.
2. **Where does admission get its backpressure signal?** Suggest admission polls the Prometheus HTTP API for booking/inventory p95 latency, error rate and in-flight count, so no new contract is needed beyond metric names. Owners: Thanzeel + Juilee agree on metric names.

## Phase 1: Each slice works standalone (Nov 2 → Sun Nov 8, M1)

Four parallel lanes, no cross-person dependencies except X1 and X4.

| ID | Task | Owner | Needs |
| --- | --- | --- | --- |
| T1 | `admission` core: oldest-first batch Lua (`ZRANGE` + `ZREM :queue` + `HSET :admitted` in one script), sign JWT per `admission-token.md`, fixed admission rate, write `:admit_rate` | Thanzeel | X1 |
| T2 | Edge proxy (NGINX) + 3 `ingress` replicas in compose; test FIFO holds across replicas | Thanzeel | nothing (ingress done) |
| T3 | Small `signTestToken()` helper so gateway and k6 can mint valid tokens before admission is wired | Thanzeel | X1 |
| J1 | `inventory` hold / confirm / release with `FOR UPDATE SKIP LOCKED`; concurrency test: 1000 parallel holds on 500 tickets → exactly 500 succeed | Juilee | X1, X4 (pg) |
| J2 | `gateway`: verify signature, expiry, user/event binding, replay (`SET admission:used:<jti> NX`) and proxy to booking | Juilee | X1, T3 (or self-signed JWT) |
| S1 | `outbox-publisher`: poll unpublished rows, publish to Kafka keyed by `aggregateId`, mark published | Sukruti | X1, X4 (kafka) |
| S2 | Idempotent-consumer helper in `common` (dedup via `processed_events` in the same txn) + DLQ after N retries | Sukruti | X4 |
| S3 | Mock `payment` service: idempotent by key, configurable failure rate and latency; writes `payment-succeeded`/`payment-failed` to outbox | Sukruti | X1 |
| U1 | React app (Vite) in `frontend/`: event list + waiting-room page **against the real ingress** (it's already done), polling then SSE | Ushasri | X1 |
| U2 | `query` service: `/events` and `/events/{id}/availability` from Redis read model (seed keys by hand for now) | Ushasri | X1 |
| U3 | k6 skeleton: N users join, poll status until admitted. Works against real ingress today | Ushasri | nothing |

## Phase 2: Feature-complete with stubs (Nov 9 → Sun Nov 15, M2)

| ID | Task | Owner | Needs |
| --- | --- | --- | --- |
| T4 | Adaptive admission: token bucket + bounded in-flight (`:inflight`); rate is a function of a feedback input (static for now, real metrics in T7) | Thanzeel | T1 |
| T5 | Prometheus/compose wiring for all services + first Grafana dashboard skeleton (queue depth, admit rate) | Thanzeel | T2 |
| J3 | `booking` reserve with `Idempotency-Key` (replay stored response via `idem:<key>`), call inventory, write hold + `booking-created` outbox row **in one transaction**; `/pay` writes `payment-requested`; `GET /bookings/{holdId}` | Juilee | J1 |
| J4 | Hold expiry worker: expire `HELD` past `expires_at`, release tickets, write `inventory-released` | Juilee | J1 |
| J5 | Export DB latency / error / in-flight metrics from booking + inventory (the names agreed in X1) | Juilee | J1, X1 |
| S4 | `notification` consumer (log/mock email) for payment and booking events | Sukruti | S2 |
| S5 | `saga` orchestrator: on `payment-requested` call payment; on `payment-succeeded` confirm hold + emit `booking-confirmed`; on `payment-failed` or timeout release hold | Sukruti | S2, S3. Inventory API stub OK until J1 lands |
| U4 | `projector`: consume events → `{evt:<eid>}:avail`, `events:list` (dedup via `{evt:<eid>}:projector:processed`) | Ushasri | S2. Event payloads per contract, stub OK |
| U5 | Checkout page (reserve → pay → status) and result page against `booking.yaml` (mock server OK) | Ushasri | U1 |
| U6 | CI: add Postgres + Kafka services so J and S tests run in CI | Ushasri | J1, S1 started |

## Phase 3: Integration (Nov 16 → Sun Nov 22, M3)

Do these in order; each pair sits together (or screen-shares) for its step. Steps 1 and 4 can run at the same time as steps 2–3 because they involve different people.

| ID | Integration step | Pair | Needs |
| --- | --- | --- | --- |
| I1 | ingress → admission → gateway accepts the real token | Thanzeel + Juilee | T4, J2 |
| I2 | reserve → outbox → Kafka → saga | Juilee + Sukruti | J3, S1, S5 |
| I3 | pay → payment success/failure → confirm/release; expiry worker releases abandoned holds | Sukruti + Juilee | I2, J4 |
| I4 | events → projector → query → UI shows live availability | Ushasri + Sukruti | S1, U2, U4 |
| X5 | **Full happy path in compose from the UI**: join → admitted → reserve → pay → confirmed (Sun Nov 22) | everyone | I1–I4, U5 |

Thanzeel is free for most of Week 3, so Thanzeel floats: unblocks whichever pair is stuck, and owns the compose file and proxy routing (frontend → ingress / gateway / query).

## Phase 4: Resilience and backpressure (Nov 23 → Sun Nov 29, M4, Thanksgiving week)

| ID | Task | Owner | Needs |
| --- | --- | --- | --- |
| T7 | Admission rate fed by real booking/inventory metrics (backpressure) | Thanzeel | T4, J5, I1 |
| T8 | Grafana dashboard: queue depth vs admit rate vs DB latency, oversell counter, saga outcomes | Thanzeel | T5, all metrics |
| U7 | `verify` script: SOLD + HELD ≤ M (no oversell) and admission order == join order (uses `seq` claim) | Ushasri | X5 |
| U8 | First full k6 flash-sale run (5–20k VUs, scaled honestly) + record numbers | Ushasri | X5, U7 |
| D1 | Drill: kill one ingress node mid-sale, FIFO still correct | Thanzeel | T2, X5 |
| D2 | Drill: kill saga/consumer mid-flow → redelivery, no duplicates | Sukruti | I3 |
| D3 | Drill: duplicate payment webhook / retry → charged once | Sukruti | I3 |
| D4 | Drill: abandoned checkout → hold expires, ticket returns, read model updates | Juilee | I3, I4 |

Keep this week light; T7, U8 and the four drills are the must-haves.

## Phase 5: Harden, report, rehearse (Nov 30 → Dec 6)

- **Feature freeze Wed Dec 2.** Only bug fixes after this.
- Each owner: README status boxes ticked, tests green in CI, service visible in Grafana (PLAN.md definition of done).
- Report sections: each person writes their slice + their drill results; Thanzeel writes architecture + integration; Ushasri writes load-test results.
- Report + slides done **Fri Dec 4**. Rehearsals **Thu Dec 3** and **Sat Dec 5**.
- Fill `docs/CONTRIBUTIONS.md` weekly, not at the end.

## Who starts what this week

- **Thanzeel:** X1 (drive contract freeze, resolve the two questions), X3 board, then T1 admission and T3 test-token helper; T2 proxy if time.
- **Juilee:** review schema + `booking.yaml` for X1, add pg pool (X4), then J1 inventory. J1 gates the critical path, so start it the day X1 merges.
- **Sukruti:** review event schemas for X1, add Kafka wrapper (X4), then S1 outbox publisher.
- **Ushasri:** review `waiting-room.yaml` for X1, then U1 and U3 against the real ingress (no stubs needed).

## Risks specific to this order

- **Juilee carries the most critical-path work** (inventory, booking, gateway, expiry worker). If J1 slips past Nov 8, move J2 (gateway) to Thanzeel, who is ahead and already owns the token contract.
- **The two contract gaps** (payment trigger, backpressure signal) will block S5 and T7 if left open past Nov 1.
- **Integration across Thanksgiving:** M3 on Nov 22 is the real deadline; anything not integrated by then should be cut, not carried.
