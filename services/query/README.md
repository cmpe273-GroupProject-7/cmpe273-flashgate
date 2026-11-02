# query

- **Owner:** Ushasri
- **Port:** 3010
- **Responsibility:** CQRS read side: event listing and availability served from Redis read model

Run locally: `npm run dev -w @flashgate/query` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## Status
- [x] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
