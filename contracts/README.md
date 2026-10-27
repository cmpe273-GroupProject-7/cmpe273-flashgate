# Contracts

The agreements between slices. **If you change anything here, open a PR and tag the other owners.**
Contracts freeze at **v1 on Sun Nov 1**; after that, only additive changes without a team discussion.

| File | Producer -> Consumer |
|---|---|
| `admission-token.md` | admission (Thanzeel) -> gateway (Juilee) |
| `redis-keys.md` | shared Redis key names and who owns each |
| `openapi/waiting-room.yaml` | ingress (Thanzeel) -> frontend (Ushasri) |
| `openapi/booking.yaml` | gateway/booking (Juilee) + query (Ushasri) -> frontend, saga |
| `events/*.json` | outbox (Sukruti) -> saga, notification, projector |
| `db/schema.sql` | Juilee owns; Sukruti owns the `outbox` and `processed_events` tables |
