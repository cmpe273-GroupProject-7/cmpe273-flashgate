# booking

- **Owner:** Juilee
- **Port:** 3004
- **Responsibility:** Booking command service: idempotency keys, call inventory for holds, write outbox rows, expose reserve/pay/get endpoints

Run locally: `npm run dev -w @flashgate/booking` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## Status
- [ ] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
