# payment

- **Owner:** Sukruti
- **Port:** 3007
- **Responsibility:** Payment service wrapping a mock/sandbox provider (Stripe test mode) with idempotent calls

Run locally: `npm run dev -w @flashgate/payment` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## Status
- [x] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
