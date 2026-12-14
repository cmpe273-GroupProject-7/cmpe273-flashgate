# Contracts (v1, frozen)

The agreements between slices. **If you change anything here, open a PR and tag the other owners.**
Contracts freeze at **v1 on Sun Nov 1**; after that, only additive changes without a team discussion.

| File | Producer -> Consumer |
|---|---|
| `admission-token.md` | admission (Thanzeel) -> gateway (Juilee) |
| `redis-keys.md` | shared Redis key names and who owns each |
| `openapi/waiting-room.yaml` | ingress (Thanzeel) -> frontend (Ushasri) |
| `openapi/booking.yaml` | gateway/booking (Juilee) + query (Ushasri) -> frontend, saga |
| `openapi/inventory.yaml` | inventory (Juilee) -> booking (Juilee), saga (Sukruti): internal hold / confirm / release |
| `events/*.json` | outbox (Sukruti) -> saga, notification, projector |
| `metrics.md` | booking + inventory (Juilee) -> admission (Thanzeel) backpressure; dashboards |
| `db/schema.sql` | Juilee owns; Sukruti owns the `outbox` and `processed_events` tables |
| `session.md` | gateway (Juilee) -> ingress (Thanzeel), gateway, frontend (Ushasri): who is signed in (added for #77) |
| `openapi/auth.yaml` | gateway (Juilee) -> frontend (Ushasri): passwordless sign-in with an emailed code (added for #77) |
| `openapi/flashgate-openapi.yaml` | every HTTP API in one file (public + internal, tagged by service), merged from the files above plus `/admin/events`, `/healthz`, payment, admission and projector routes; for docs and Swagger UI |

## v1 decisions (X1)

1. **What triggers payment?** `POST /bookings/{holdId}/pay` writes a `payment-requested` event to the outbox; the saga consumes it and calls payment. See `events/README.md` for the full flow.
2. **Where does admission get its backpressure signal?** It polls the Prometheus HTTP API for the booking/inventory metrics named in `metrics.md`. No new service-to-service call.

## Sign-off

Each owner approves the PR that froze v1 after checking the files they produce or consume.

| Owner | Files |
|---|---|
| Thanzeel | `admission-token.md`, `redis-keys.md`, `openapi/waiting-room.yaml`, `metrics.md` |
| Juilee | `db/schema.sql`, `openapi/booking.yaml`, `metrics.md`, `events/payment-requested.json` |
| Sukruti | `events/*`, `outbox` and `processed_events` tables |
| Ushasri | `openapi/waiting-room.yaml`, `openapi/booking.yaml` (query endpoints), event payloads used by the projector |

`packages/common/test/contracts.test.js` checks that every event schema parses, follows the envelope, and is listed in `events/README.md`, and that `createDbMetrics()` exports exactly the names in `metrics.md`.
