# notification

- **Owner:** Sukruti
- **Port:** 3008
- **Responsibility:** Notification service (email/push, mocked) driven by Kafka events

Run locally: `npm run dev -w @flashgate/notification` (needs `npm install` at repo root first).
Exposes `/healthz` and `/metrics` automatically via `@flashgate/common`.

## Status
- [x] Skeleton running
- [ ] Core logic
- [ ] Tests
- [ ] Metrics & dashboard panel
