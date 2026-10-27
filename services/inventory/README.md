# inventory

- **Owner:** Juilee
- **Port:** 3005
- **Responsibility:** Inventory service: atomic hold/confirm/release with TTL against PostgreSQL unique constraints; hold expiry worker

Run locally: `npm run dev -w @flashgate/inventory` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## Status
- [ ] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
