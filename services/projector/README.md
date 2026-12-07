# projector

- **Owner:** Ushasri
- **Port:** 3011
- **Responsibility:** Kafka consumer that projects booking/inventory events into the Redis read model

Run locally: `npm run dev -w @flashgate/projector` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## How it works
Reads `booking-created`, `booking-confirmed` and `inventory-released`. For each event it **recounts that concert's seats in Postgres** (the source of truth) and writes `available` / `held` / `sold`, plus a `sections` JSON array with the same counts per venue section (#134), to `{evt:<eventId>}:avail` in one `HSET`. Totals and sections come from one query (`GROUP BY ROLLUP (section_id)`), so they always agree. At start-up the projector adds the `sections` table and `tickets.section_id` if the database lacks them (`src/schema.js`), because deploys do not re-run `schema.sql`; at start-up it overwrites every concert's counts the same way. Counting instead of adding +1/-1 means the order of events across topics does not matter, replays and redeliveries change nothing, and any drift is corrected by the next event or restart. Cost: one small indexed query per event.

## Status
- [x] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
