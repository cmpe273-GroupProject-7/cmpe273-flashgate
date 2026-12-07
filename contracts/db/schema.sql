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
  owner_id      TEXT,                       -- #145: set by a face-value transfer; NULL = the buyer (holds.user_id)
  transfers     INTEGER NOT NULL DEFAULT 0, -- #145: transfers so far (limit per ticket); part of every ticket code
  checked_in_at TIMESTAMPTZ,                -- #145: first accepted scan at the door (single entry)
  UNIQUE (event_id, seat_label)
);
CREATE INDEX IF NOT EXISTS tickets_available_idx ON tickets (event_id) WHERE status = 'AVAILABLE';
-- confirm/release find a hold's tickets by hold_id (added after v1, additive).
CREATE INDEX IF NOT EXISTS tickets_hold_idx ON tickets (hold_id) WHERE hold_id IS NOT NULL;
-- #145 (additive): older databases get the three columns above here, or from booking at start-up
-- (ensureTicketColumns in packages/common/src/tickets.js), since Postgres runs this file only on an empty volume.
-- Checked first, so re-running this file on a current database takes no lock on tickets.
DO $$
BEGIN
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'tickets'
        AND column_name IN ('owner_id', 'transfers', 'checked_in_at')) < 3 THEN
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS owner_id TEXT,
                        ADD COLUMN IF NOT EXISTS transfers INTEGER NOT NULL DEFAULT 0,
                        ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ;
  END IF;
  -- "My tickets" finds tickets passed to a user by owner_id.
  IF to_regclass('tickets_owner_idx') IS NULL THEN
    CREATE INDEX tickets_owner_idx ON tickets (owner_id) WHERE owner_id IS NOT NULL;
  END IF;
END $$;

-- One audit row per face-value transfer (#145). The CHECK is the no-markup rule. No foreign key on purpose: the audit
-- row outlives the ticket, and a key would lock tickets during every transfer and every schema load.
CREATE TABLE IF NOT EXISTS ticket_transfers (
  id               BIGSERIAL PRIMARY KEY,
  ticket_id        BIGINT NOT NULL,
  from_user_id     TEXT NOT NULL,
  to_user_id       TEXT NOT NULL,
  face_value_cents INTEGER NOT NULL,
  price_cents      INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0 AND price_cents <= face_value_cents),
  transferred_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ticket_transfers_ticket_idx ON ticket_transfers (ticket_id);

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
-- payload holds only the inner event payload; the publisher builds the envelope (see events/README.md).
-- A row the publisher can't send (malformed payload, unknown topic) gets failed_at + last_error and is skipped.
CREATE TABLE IF NOT EXISTS outbox (
  id           BIGSERIAL PRIMARY KEY,
  event_id     UUID NOT NULL UNIQUE,
  topic        TEXT NOT NULL,
  key          TEXT NOT NULL,
  payload      JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  failed_at    TIMESTAMPTZ,
  last_error   TEXT
);
-- Databases created from the v1 schema have outbox without these columns (CREATE TABLE above is skipped).
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ,
                   ADD COLUMN IF NOT EXISTS last_error TEXT;
CREATE INDEX IF NOT EXISTS outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL AND failed_at IS NULL;

-- Idempotent consumers (owner: Sukruti).
CREATE TABLE IF NOT EXISTS processed_events (
  consumer     TEXT NOT NULL,
  event_id     UUID NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

-- Delivery attempts per consumer and message (owner: Sukruti). Counted before each try, outside the handler's
-- transaction, so the retry limit holds even if a message crashes the process: after the limit it goes to the
-- DLQ (dlq_at set) instead of looping forever. The row is deleted when the message is handled.
CREATE TABLE IF NOT EXISTS consumer_attempts (
  consumer   TEXT NOT NULL,
  event_id   UUID NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  dlq_at     TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

-- Saga's record of each booking it is orchestrating (owner: Sukruti). Filled from booking-created,
-- so later steps (payment result, timeout) have the user, seats and amount without asking anyone.
CREATE TABLE IF NOT EXISTS saga_state (
  hold_id          UUID PRIMARY KEY,
  event_id         TEXT NOT NULL,
  user_id          TEXT NOT NULL,
  ticket_ids       TEXT[] NOT NULL,
  amount_cents     INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('HELD','PAYMENT_PENDING','CANCELLING','CONFIRMED','RELEASED')),
  payment_id       TEXT,
  payment_deadline TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS saga_state_deadline_idx ON saga_state (payment_deadline) WHERE status = 'PAYMENT_PENDING';
-- Saga progress (S5, added after v1, additive). The saga's event handlers only record what happened; a worker does
-- the HTTP calls (charge, cancel at the deadline, confirm/release) for rows whose next_attempt_at has come, so a
-- crash, a restart or another saga copy picks up exactly where it stopped. outcome = what the saga decided
-- (CONFIRM / RELEASE) while inventory has not acknowledged it yet. Databases created before this need the ALTER.
ALTER TABLE saga_state ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
                       ADD COLUMN IF NOT EXISTS payment_method  TEXT,
                       ADD COLUMN IF NOT EXISTS outcome         TEXT CHECK (outcome IN ('CONFIRM','RELEASE')),
                       ADD COLUMN IF NOT EXISTS release_reason  TEXT,
                       ADD COLUMN IF NOT EXISTS attempts        INTEGER NOT NULL DEFAULT 0,
                       ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ,
                       ADD COLUMN IF NOT EXISTS last_error      TEXT,
                       ADD COLUMN IF NOT EXISTS created_at      TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS saga_state_due_idx ON saga_state (next_attempt_at) WHERE status IN ('PAYMENT_PENDING','CANCELLING');
-- Admission slot (#117, added after v1, additive). queue_token comes from booking-created; once the booking is
-- CONFIRMED or RELEASED the saga calls POST /admission/release so the next person in line is admitted at once.
-- admission_next_at / admission_attempts = when to try again if admission is down. The saga runs these same
-- statements at startup when the columns are missing (ADMISSION_COLUMNS_SQL in services/saga/src/saga.js).
ALTER TABLE saga_state ADD COLUMN IF NOT EXISTS queue_token        TEXT,
                       ADD COLUMN IF NOT EXISTS admission_released BOOLEAN NOT NULL DEFAULT false,
                       ADD COLUMN IF NOT EXISTS admission_next_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
                       ADD COLUMN IF NOT EXISTS admission_attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS saga_state_admission_due_idx ON saga_state (admission_next_at)
  WHERE queue_token IS NOT NULL AND NOT admission_released AND status IN ('CONFIRMED','RELEASED');

-- Mock payments, one per hold (owner: Sukruti). idempotency_key makes redelivered requests safe;
-- deadline + conditional status updates let a timeout cancel and a late success never both win.
CREATE TABLE IF NOT EXISTS payments (
  hold_id         UUID PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  payment_id      TEXT UNIQUE,
  user_id         TEXT NOT NULL,
  amount_cents    INTEGER NOT NULL,
  payment_method  TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('PROCESSING','SUCCEEDED','FAILED','CANCELLED')),
  failure_reason  TEXT,
  deadline        TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Processor retries (added after v1, additive). A temporary processor_error is retried with backoff inside the
-- deadline: attempts = processor tries so far, retry_at = when the next try's answer is due (NULL = first try).
-- Kept in the table, not in memory, so a crash or restart mid-wait still retries on time.
-- Databases created before this need the ALTER.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0,
                     ADD COLUMN IF NOT EXISTS retry_at TIMESTAMPTZ;

-- One notification per booking outcome (owner: Sukruti). Claimed before sending, so redeliveries
-- and two events about the same outcome never message the user twice.
CREATE TABLE IF NOT EXISTS notifications_sent (
  hold_id UUID NOT NULL,
  kind    TEXT NOT NULL CHECK (kind IN ('CONFIRMED','PAYMENT_FAILED','PAYMENT_TIMEOUT','EXPIRED','CANCELLED')),
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (hold_id, kind)
);

-- Demo seed: one event with 500 tickets (raise for load tests).
INSERT INTO events (id, name, venue, starts_at) VALUES
  ('evt-demo-1', 'Demo Concert', 'SJSU Event Center', now() + interval '30 days')
ON CONFLICT DO NOTHING;
INSERT INTO tickets (event_id, seat_label)
  SELECT 'evt-demo-1', 'GA-' || g FROM generate_series(1, 500) g
ON CONFLICT DO NOTHING;
