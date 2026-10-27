# admission

- **Owner:** Thanzeel
- **Port:** 3002
- **Responsibility:** Admission controller: pick oldest-first batches, adaptive token-bucket limiter with bounded in-flight, issue signed expiring single-use admission tokens

Run locally: `npm run dev -w @flashgate/admission` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## Status
- [ ] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
