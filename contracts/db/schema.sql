-- FlashGate PostgreSQL schema (v1). Loaded automatically by docker compose on first start.
CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  venue       TEXT NOT NULL,
  starts_at   TIMESTAMPTZ NOT NULL,
  price_cents INTEGER NOT NULL DEFAULT 5000
);

-- One row per ticket. UNIQUE(event_id, seat_label) + atomic status transitions = no overselling.
CREATE TABLE IF NOT EXISTS tickets (
  id         BIGSERIAL PRIMARY KEY,
  event_id   TEXT NOT NULL REFERENCES events(id),
  seat_label TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE','HELD','SOLD')),
  hold_id    UUID,
  UNIQUE (event_id, seat_label)
);
CREATE INDEX IF NOT EXISTS tickets_available_idx ON tickets (event_id) WHERE status = 'AVAILABLE';
-- confirm/release find a hold's tickets by hold_id (added after v1, additive).
CREATE INDEX IF NOT EXISTS tickets_hold_idx ON tickets (hold_id) WHERE hold_id IS NOT NULL;

-- Hold = time-limited reservation. idempotency_key UNIQUE makes reserve retries safe.
CREATE TABLE IF NOT EXISTS holds (
  id              UUID PRIMARY KEY,
  event_id        TEXT NOT NULL REFERENCES events(id),
  user_id         TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'HELD' CHECK (status IN ('HELD','PAYMENT_PENDING','CONFIRMED','RELEASED','EXPIRED')),
  expires_at      TIMESTAMPTZ NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS holds_expiry_idx ON holds (expires_at) WHERE status = 'HELD';

CREATE TABLE IF NOT EXISTS bookings (
  id         UUID PRIMARY KEY,
  hold_id    UUID NOT NULL UNIQUE REFERENCES holds(id),
  user_id    TEXT NOT NULL,
  payment_id TEXT,
  status     TEXT NOT NULL CHECK (status IN ('CONFIRMED','CANCELLED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Transactional outbox (owner: Sukruti). Written in the same DB transaction as the state change.
CREATE TABLE IF NOT EXISTS outbox (
  id           BIGSERIAL PRIMARY KEY,
  event_id     UUID NOT NULL UNIQUE,
  topic        TEXT NOT NULL,
  key          TEXT NOT NULL,
  payload      JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;

-- Idempotent consumers (owner: Sukruti).
CREATE TABLE IF NOT EXISTS processed_events (
  consumer     TEXT NOT NULL,
  event_id     UUID NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

-- Demo seed: one event with 500 tickets (raise for load tests).
INSERT INTO events (id, name, venue, starts_at) VALUES
  ('evt-demo-1', 'Demo Concert', 'SJSU Event Center', now() + interval '30 days')
ON CONFLICT DO NOTHING;
INSERT INTO tickets (event_id, seat_label)
  SELECT 'evt-demo-1', 'GA-' || g FROM generate_series(1, 500) g
ON CONFLICT DO NOTHING;
