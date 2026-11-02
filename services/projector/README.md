# projector

- **Owner:** Ushasri
- **Port:** 3011
- **Responsibility:** Kafka consumer that projects booking/inventory events into the Redis read model

Run locally: `npm run dev -w @flashgate/projector` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## Status
- [x] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
