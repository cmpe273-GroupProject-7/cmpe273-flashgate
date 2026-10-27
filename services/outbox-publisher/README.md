# outbox-publisher

- **Owner:** Sukruti
- **Port:** 3009
- **Responsibility:** Transactional outbox publisher: poll outbox table and publish to Kafka; includes idempotent-consumer helper and dead-letter handling

Run locally: `npm run dev -w @flashgate/outbox-publisher` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## Status
- [ ] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
