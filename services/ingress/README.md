# ingress

- **Owner:** Thanzeel
- **Port:** 3001
- **Responsibility:** Join-queue endpoint: take next number from the atomic global sequencer (Redis INCR/Lua), insert opaque queue token into the Sorted Set, serve queue status (polling + SSE)

Run locally: `npm run dev -w @flashgate/ingress` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## Status
- [ ] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
