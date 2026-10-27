# FlashGate - Project Plan

**Course:** CMPE 273, Section 01, SJSU · **Team 7:** Thanzeel (lead), Juilee, Sukruti, Ushasri
**Final demo: Mon Dec 7, 2026** (live demo, architecture review, resilience results, individual contributions, peer evaluation)
**Stack:** Node.js 22 (Express), Redis, Kafka, PostgreSQL, React, Docker Compose, Prometheus/Grafana, k6

## 1. Ownership

| Owner | Services / areas | Hardest part |
|---|---|---|
| **Thanzeel** | `ingress`, `admission`, edge proxy (NGINX/Envoy), Grafana dashboards, contracts, final integration | Atomic sequencer + FIFO queue; adaptive admission with backpressure |
| **Juilee** | `gateway`, `booking`, `inventory`, `contracts/db` schema | No-oversell atomic holds; token replay protection; idempotency |
| **Sukruti** | `outbox-publisher`, `saga`, `payment`, `notification` | Outbox + idempotent consumers; saga compensation |
| **Ushasri** | `query`, `projector`, `frontend/`, `loadtests/`, CI | Read model consistency; k6 flash-sale test proving 0 oversells and FIFO order |

Everyone owns: unit tests for their services, a service README, Prometheus metrics, and their part of the final report.

## 2. Schedule (6 weeks)

| Week | Dates | Goal | Milestone (exit criteria) |
|---|---|---|---|
| 0 | Oct 26 - Nov 1 | Kickoff, contracts, skeletons | **M0 (Sun Nov 1):** repo + CI green, contracts v1 frozen, `npm run infra:up` works for everyone, every service starts and serves `/healthz` |
| 1 | Nov 2 - Nov 8 | Each slice works standalone | **M1 (Sun Nov 8):** see per-person list below |
| 2 | Nov 9 - Nov 15 | Core features complete | **M2 (Sun Nov 15):** each slice feature-complete against contracts, tested with stubs/mocks of neighbours |
| 3 | Nov 16 - Nov 22 | **Integration** | **M3 (Sun Nov 22):** end-to-end happy path: join queue -> admitted -> reserve -> pay -> confirmed, in docker compose |
| 4 | Nov 23 - Nov 29 | Resilience + backpressure (Thanksgiving Thu Nov 26: keep scope light) | **M4 (Sun Nov 29):** adaptive admission fed by DB metrics; failure drills run; Grafana dashboard; first full k6 run |
| 5 | Nov 30 - Dec 6 | Harden, report, rehearse | **Feature freeze Wed Dec 2.** Report + slides done Fri Dec 4. Two full demo rehearsals (Thu Dec 3, Sat Dec 5) |
| - | **Mon Dec 7** | **Final demo** | |

### Week 1 (M1) targets by person
- **Thanzeel:** sequencer Lua script + Sorted Set queue on one ingress; `/queue/join` and `/queue/status`; unit tests for FIFO ordering under concurrent joins.
- **Juilee:** schema loaded; inventory `hold/confirm/release` with `FOR UPDATE SKIP LOCKED`; concurrency test (1000 parallel holds on 500 tickets -> exactly 500 succeed).
- **Sukruti:** outbox publisher publishes a row to Kafka; one idempotent consumer with dedup via `processed_events`; DLQ path.
- **Ushasri:** React shell (event list, waiting-room page with fake position); `query` service serving availability from Redis; k6 script skeleton.

### Week 2 (M2) targets by person
- **Thanzeel:** run 3 ingress instances behind the proxy; admission controller (oldest-first batches); token bucket + bounded in-flight; admission-token signing.
- **Juilee:** gateway verifies tokens (signature, expiry, replay, user binding); booking reserve with `Idempotency-Key`; hold expiry worker.
- **Sukruti:** saga orchestrator (confirm on `payment-succeeded`, release on `payment-failed`/timeout); mock payment service; notification service.
- **Ushasri:** projector updates read model from events; live position via SSE; checkout page; CI runs tests.

## 3. Integration order (Week 3)
1. ingress -> admission -> token verified at gateway (Thanzeel + Juilee)
2. reserve -> outbox -> Kafka -> saga (Juilee + Sukruti)
3. payment success/failure -> confirm/release (Sukruti + Juilee)
4. events -> projector -> query -> UI (Ushasri + Sukruti)
5. UI end to end (everyone, Sun Nov 22)

## 4. Proof we need for the demo and report
- **No oversell:** k6 test with N users competing for M < N tickets; final DB count of SOLD+HELD never exceeds M.
- **Fairness:** join order (sequence) equals admission order; script compares them.
- **Backpressure:** graph of queue depth vs. admission rate vs. DB latency; show admission slowing when DB is stressed.
- **Resilience drills (record each):** kill one ingress node; kill the saga/consumer mid-flow (redelivery, no duplicates); duplicate payment webhook; abandoned checkout (hold expires, ticket returns).
- **Individual contributions:** each person's PRs/commits map to their slice (see `docs/CONTRIBUTIONS.md`).

## 5. Working agreements
- `main` is protected: PR + 1 review + green CI. Branch names `<name>/<topic>`.
- Twice-weekly 20-min sync (suggest Tue/Fri) + async updates in the group chat; track tasks in GitHub Projects.
- Contract changes only via PR touching `contracts/` and tagging affected owners.
- Everything runs from `docker compose`; no "works on my machine".
- Blocked >1 day? Tell Thanzeel immediately; we re-balance rather than wait.

## 6. Risks and mitigations
| Risk | Mitigation |
|---|---|
| Kafka/Redis Cluster setup eats time | Develop on single-node Redis and single-broker Kafka; keep cluster/partition story to a documented design + one demo of key hash tags |
| Integration slips into Thanksgiving week | Stubs/mocks by contract from Week 1; integrate in Week 3 not Week 5 |
| Load test can't hit "millions" locally | Scale down (e.g. 5-20k virtual users) and state the ratio honestly; show per-node throughput numbers |
| One person is a bottleneck | Pair on integration days; lead takes over test/dashboard chores |
| Course deliverable surprises | Re-read the assignment rubric at M0 and M3; adjust this plan |

## 7. Definition of done (per service)
Runs under compose · `/healthz` + `/metrics` · tests pass in CI · README current · matches contracts · appears in Grafana.
