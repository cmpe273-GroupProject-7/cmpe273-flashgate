# Team status: what's done and what's pending

_Snapshot as of **Sat Nov 7, 2026** (end of Week 1, one day before **M1 on Sun Nov 8**). Built from merged PRs, commits on `main`, open/closed issues, service README checkboxes, [`PLAN.md`](PLAN.md) and [`TASK-ORDER.md`](TASK-ORDER.md)._

Task IDs follow `TASK-ORDER.md` (`T` Thanzeel, `J` Juilee, `S` Sukruti, `U` Ushasri, `X` shared).

## At a glance

| Person | Done (merged to `main`) | Week 1 (M1) tasks still open | Status vs plan |
| --- | --- | --- | --- |
| **Thanzeel** | Scaffold, ingress, X1, T1, T2, T3, X3 | none | Ahead: all Phase 0/1 work done, Phase 2 (T4, T5) can start now |
| **Juilee** | X4 (pg), J1, J2, X2 contract fixes | none | On track: critical-path J1 landed Nov 3; J2 (planned Week 2) also done |
| **Sukruti** | X2 contract review, X4 (Kafka), skeletons | S1, S2, S3 | Behind: S1 is on the critical path and has not started on `main` |
| **Ushasri** | Skeleton checks for query + projector | U1, U2, U3 | Behind: no frontend, query or k6 code merged yet |

## Thanzeel (lead)

**Done**

- **Scaffold** ([#1](https://github.com/cmpe273-GroupProject-7/flashgate/pull/1)): monorepo, 11 service stubs with `/healthz` + `/metrics`, `packages/common`, contracts v1 drafts, docker compose (Redis, Kafka, Postgres, Prometheus, Grafana), CI.
- **Ingress** ([#2](https://github.com/cmpe273-GroupProject-7/flashgate/pull/2)): atomic Lua sequencer + Sorted Set FIFO, `/queue/join`, `/queue/status`, `/queue/stream` (SSE), metrics, 13 tests incl. 500 concurrent joins.
- **X1 contract freeze** ([#4](https://github.com/cmpe273-GroupProject-7/flashgate/pull/4)): added the `payment-requested` event and agreed backpressure metric names (both open questions closed).
- **T1 + T3** ([#7](https://github.com/cmpe273-GroupProject-7/flashgate/pull/7)): admission oldest-first batches, signed admission tokens at a fixed rate, `signTestToken()` helper.
- **T2** ([#9](https://github.com/cmpe273-GroupProject-7/flashgate/pull/9)): NGINX edge proxy in front of 3 ingress replicas, FIFO verified with `npm run check:fifo`.
- **X3**: GitHub issues created for every task ID (#3–#41).

**Pending**

| ID | Task | Phase / due | Needs | Issue |
| --- | --- | --- | --- | --- |
| T4 | Adaptive admission: token bucket + bounded in-flight | Phase 2, Nov 15 | T1 ✅ | [#35](https://github.com/cmpe273-GroupProject-7/flashgate/issues/35) |
| T5 | Prometheus wiring for all services + first Grafana dashboard | Phase 2, Nov 15 | T2 ✅ | [#36](https://github.com/cmpe273-GroupProject-7/flashgate/issues/36) |
| — | Proxy routing: frontend → ingress / gateway / query | Phase 3 | U1, U2 | [#37](https://github.com/cmpe273-GroupProject-7/flashgate/issues/37) |
| I1 | ingress → admission → gateway accepts real token (with Juilee) | Phase 3, Nov 22 | T4, J2 ✅ | — |
| T7 | Admission rate driven by real booking/inventory metrics | Phase 4, Nov 29 | T4, J5, I1 | [#38](https://github.com/cmpe273-GroupProject-7/flashgate/issues/38) |
| T8 | Grafana dashboard: queue vs admit rate vs DB latency, oversell, saga outcomes | Phase 4 | T5, all metrics | [#39](https://github.com/cmpe273-GroupProject-7/flashgate/issues/39) |
| D1 | Drill: kill one ingress node mid-sale | Phase 4 | T2 ✅, X5 | [#40](https://github.com/cmpe273-GroupProject-7/flashgate/issues/40) |
| — | Report: architecture and integration sections | Phase 5, Dec 4 | — | [#41](https://github.com/cmpe273-GroupProject-7/flashgate/issues/41) |
| — | Fill in own section of `CONTRIBUTIONS.md` (currently empty) | weekly | — | — |

## Juilee

**Done**

- **X4 (pg)** + **J1 inventory** ([#44](https://github.com/cmpe273-GroupProject-7/flashgate/pull/44)): shared Postgres pool and `withTransaction` in `common`; inventory hold / confirm / release with `FOR UPDATE SKIP LOCKED`, all-or-nothing and idempotent; M1 test passes (1000 parallel holds through 4 replicas on 500 seats → exactly 500); Postgres added to CI. Follow-up: confirm writes the `bookings` row and release accepts `PAYMENT_TIMEOUT` (matches Sukruti's X2 review).
- **J2 gateway** ([#45](https://github.com/cmpe273-GroupProject-7/flashgate/pull/45)): verifies token signature, expiry, user/event binding, single use keyed by `Idempotency-Key` so retries replay; proxies to booking; 50 concurrent reserves on one token reach booking once. Done a week early.
- **CONTRIBUTIONS.md** Week 1 entry ([#46](https://github.com/cmpe273-GroupProject-7/flashgate/pull/46), [#47](https://github.com/cmpe273-GroupProject-7/flashgate/pull/47)).

**Pending**

| ID | Task | Phase / due | Needs | Issue |
| --- | --- | --- | --- | --- |
| J3 | Booking reserve with `Idempotency-Key` + hold + `booking-created` outbox row in one txn; `/pay` writes `payment-requested` (**critical path**) | Phase 2, Nov 15 | J1 ✅ | [#21](https://github.com/cmpe273-GroupProject-7/flashgate/issues/21) |
| J4 | Hold expiry worker releases abandoned holds, writes `inventory-released` | Phase 2, Nov 15 | J1 ✅ | [#22](https://github.com/cmpe273-GroupProject-7/flashgate/issues/22) |
| J5 | Export DB latency / error / in-flight metrics from booking + inventory | Phase 2, Nov 15 | J1 ✅ | [#23](https://github.com/cmpe273-GroupProject-7/flashgate/issues/23) |
| I1–I3 | Integration with Thanzeel (I1) and Sukruti (I2, I3) | Phase 3, Nov 22 | J3, S1, S5 | — |
| D4 | Drill: abandoned checkout returns the ticket | Phase 4 | I3, I4 | [#24](https://github.com/cmpe273-GroupProject-7/flashgate/issues/24) |

## Sukruti

**Done**

- **X2 contract review** ([#42](https://github.com/cmpe273-GroupProject-7/flashgate/pull/42)): optional event fields, `saga` and `payment` tables in `schema.sql`, event README rules, plus a migration for new outbox columns on existing databases.
- **X4 (Kafka)** ([#48](https://github.com/cmpe273-GroupProject-7/flashgate/pull/48)): Kafka producer/consumer wrapper and graceful-shutdown helper in `packages/common`, with tests.
- **X2 skeletons**: marked saga, payment, notification and outbox-publisher skeletons running.

**Pending**

| ID | Task | Phase / due | Needs | Issue |
| --- | --- | --- | --- | --- |
| S1 | Outbox publisher: poll unpublished rows, publish keyed by `aggregateId`, mark published (**critical path**) | Phase 1, **Nov 8** | X4 ✅ | [#15](https://github.com/cmpe273-GroupProject-7/flashgate/issues/15) |
| S2 | Idempotent-consumer helper (`processed_events` in same txn) + DLQ | Phase 1, **Nov 8** | X4 ✅ | [#16](https://github.com/cmpe273-GroupProject-7/flashgate/issues/16) |
| S3 | Mock payment service (idempotent, configurable failures/latency) | Phase 1, **Nov 8** | X1 ✅ | [#17](https://github.com/cmpe273-GroupProject-7/flashgate/issues/17) |
| S4 | Notification consumer | Phase 2, Nov 15 | S2 | [#25](https://github.com/cmpe273-GroupProject-7/flashgate/issues/25) |
| S5 | Saga orchestrator (**critical path**) | Phase 2, Nov 15 | S2, S3 | [#26](https://github.com/cmpe273-GroupProject-7/flashgate/issues/26) |
| D2, D3 | Drills: kill saga mid-flow; duplicate payment charges once | Phase 4 | I3 | [#27](https://github.com/cmpe273-GroupProject-7/flashgate/issues/27), [#28](https://github.com/cmpe273-GroupProject-7/flashgate/issues/28) |
| — | Fill in own section of `CONTRIBUTIONS.md` (currently empty) | weekly | — | — |

## Ushasri

**Done**

- **X2 skeletons** ([#43](https://github.com/cmpe273-GroupProject-7/flashgate/pull/43)): verified query and projector skeletons run, ticked their README boxes.

**Pending**

| ID | Task | Phase / due | Needs | Issue |
| --- | --- | --- | --- | --- |
| U1 | React app: event list + waiting room against the real ingress | Phase 1, **Nov 8** | X1 ✅ | [#18](https://github.com/cmpe273-GroupProject-7/flashgate/issues/18) |
| U2 | Query service: `/events` and availability from Redis | Phase 1, **Nov 8** | X1 ✅ | [#20](https://github.com/cmpe273-GroupProject-7/flashgate/issues/20) |
| U3 | k6 skeleton against the real ingress | Phase 1, **Nov 8** | nothing | [#19](https://github.com/cmpe273-GroupProject-7/flashgate/issues/19) |
| U4 | Projector builds the Redis read model from events | Phase 2, Nov 15 | S2 | [#29](https://github.com/cmpe273-GroupProject-7/flashgate/issues/29) |
| U5 | Checkout + result pages | Phase 2, Nov 15 | U1 | [#30](https://github.com/cmpe273-GroupProject-7/flashgate/issues/30) |
| U6 | CI runs Postgres and Kafka (Postgres already added by Juilee in #44; Kafka still missing) | Phase 2, Nov 15 | — | [#31](https://github.com/cmpe273-GroupProject-7/flashgate/issues/31) |
| U7 | Verify script: no oversell, admission order == join order | Phase 4 | X5 | [#32](https://github.com/cmpe273-GroupProject-7/flashgate/issues/32) |
| U8 | Full k6 flash-sale run (**critical path**) | Phase 4 | X5, U7 | [#33](https://github.com/cmpe273-GroupProject-7/flashgate/issues/33) |
| — | Fill in own section of `CONTRIBUTIONS.md` (currently empty) | weekly | — | — |

## Critical path check

Contracts (X1) ✅ → inventory holds (J1) ✅ → **booking reserve + outbox (J3)** ⏳ → **outbox publisher (S1)** ⏳ → saga (S5) → end-to-end in compose (X5, Nov 22) → full k6 run (U8).

The two items that can move the demo right now are **S1** (due tomorrow, not started on `main`) and **J3** (due Nov 15, unblocked).

## Risks and suggested actions

1. **Sukruti's Phase 1 lane (S1–S3) is open one day before M1.** S1 gates S5 and integration step I2. Suggest a check-in this weekend; if S1 slips past Nov 10, Thanzeel (who is ahead) could pair on it or take S3 (mock payment) to free Sukruti for S1/S2.
2. **Ushasri's Phase 1 lane (U1–U3) has no code merged.** None of it is blocked (ingress is done), so it only needs time. U3 (k6) feeds U8, which is on the critical path in Week 4.
3. **Juilee carries the rest of the critical path (J3, J4, J5).** J2 being done early helps; keep the TASK-ORDER fallback of moving work to Thanzeel if J3 slips.
4. **Issue hygiene:** #11 (X4 pg), #13 (J1) and #14 (J2) are still open although their PRs (#44, #45) merged. These can be closed. #10 (X2) is still open; every service README except `booking` has "Skeleton running" ticked, so ticking booking's box would let it close too.
5. **`CONTRIBUTIONS.md`** only has Juilee's entry. Thanzeel, Sukruti and Ushasri should add Week 1 lines before M1.
