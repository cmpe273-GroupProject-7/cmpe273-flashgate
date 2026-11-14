# Individual contributions

Fill this in weekly (2-3 lines each). It feeds the final report and the individual-contribution part of the Dec 7 evaluation.

## Thanzeel
- **Week 0-1 (Oct 26-Nov 8):** monorepo scaffold, service stubs, contracts v1 drafts, compose and CI ([#1](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/1)); ingress with an atomic Lua sequencer + Sorted Set FIFO, status and SSE, 500 concurrent joins tested ([#2](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/2)); drove the contract freeze and closed both open questions (X1, [#4](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/4)); admission oldest-first batches with signed tokens and `signTestToken()` (T1 + T3, [#7](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/7)); NGINX proxy over 3 ingress replicas with FIFO verified across them (T2, [#9](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/9)); GitHub issues for every task (X3).
- **Week 2 (Nov 9-15):** adaptive admission: token bucket, bounded in-flight leases with `POST /admission/release`, rate driven by a feedback input (T4, [#50](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/50)). Prometheus job per service with per-replica ingress targets, admission wired to Prometheus for T7, and a provisioned Grafana **FlashGate overview** dashboard (queue depth vs admit rate, in-flight, service health, backpressure inputs), with config tests that keep compose, Prometheus, the dashboard and `contracts/metrics.md` in sync (T5, [#59](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/59)).

## Juilee
- **Week 1 (Nov 2-8):** inventory hold/confirm/release with `FOR UPDATE SKIP LOCKED`, all-or-nothing and idempotent, plus the M1 test: 1000 parallel holds through 4 replicas on 500 tickets -> exactly 500 succeed. Also the shared Postgres pool + `withTransaction` in `common` (X4) and a Postgres service in CI ([#44](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/44)).
- Confirm writes the `bookings` row and release accepts `PAYMENT_TIMEOUT`, matching the X2 contract review ([#42](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/42)).
- Gateway admission-token checks (J2): signature/expiry, user/event binding, single use keyed by `Idempotency-Key` so retries replay, proxy to booking; 50 concurrent reserves on one token reach booking once ([#45](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/45), merged).

## Sukruti
- **Week 1 (Nov 2-8):** X2 contract review of `events/*`, `outbox` and `processed_events`: walked one booking end to end and fixed the gaps found. Added a `PAYMENT_TIMEOUT` release reason with a cancel-first payment timeout (no charge for seats already given away), optional `userId` on payment and release events, release `reason` / confirm `paymentId` bodies, `saga_state`, `payments` and `notifications_sent` tables, and event README rules (which `eventId` dedupes, outbox stores the inner payload, `ticketIds` as text, retries/DLQ, one active publisher). Made `schema.sql` safe to re-run on existing databases (`ALTER … ADD COLUMN IF NOT EXISTS`, tested old→new) ([#42](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/42)).
- Kafka producer/consumer wrapper in `common` (X4): idempotent producer keyed by `aggregateId` so each booking's events stay ordered, consumer that commits only after the handler succeeds, envelope validation per the contract, brokers from env; plus `startWithCleanup()` so services finish their current message and close Kafka/DB cleanly on shutdown. Tested against the compose Kafka ([#48](https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/pull/48)).
- Ran the stack and ticked "Skeleton running" for saga, payment, notification and outbox-publisher (X2).

## Ushasri
- 
