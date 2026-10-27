# gateway

- **Owner:** Juilee
- **Port:** 3003
- **Responsibility:** Protected booking gateway: verify admission token signature, expiry, replay (Redis) and user binding before proxying to booking

Run locally: `npm run dev -w @flashgate/gateway` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## Status
- [ ] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
