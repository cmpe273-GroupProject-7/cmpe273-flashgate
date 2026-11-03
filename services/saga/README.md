# saga

- **Owner:** Sukruti
- **Port:** 3006
- **Responsibility:** Saga orchestrator for booking/payment lifecycle: confirm hold on payment success, release on failure/timeout

Run locally: `npm run dev -w @flashgate/saga` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## Status
- [x] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
