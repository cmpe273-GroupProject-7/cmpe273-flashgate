-- Read-only access for Grafana's "FlashGate sale" dashboard (T8). Run by the `grafana-db-init` compose service on
-- every `up` (safe to re-run), after contracts/db/schema.sql has created the tables:
--   psql -v ON_ERROR_STOP=1 -v grafana_password="$GRAFANA_DB_PASSWORD" -f grafana-readonly.sql
--
-- Grafana sends a panel's SQL in the query request itself, so anyone who can view a dashboard can send any SQL the
-- datasource's role may run (on AWS that is every anonymous visitor). The role therefore sees only the aggregate
-- views below: no user ids, no table privileges, no writes, no temp tables, short statement timeout.
-- The views run with their owner's rights, which is how they can read tables the role itself cannot.

SELECT 'CREATE ROLE grafana_ro'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') \gexec

ALTER ROLE grafana_ro WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 5
  PASSWORD :'grafana_password';
ALTER ROLE grafana_ro SET default_transaction_read_only = on;
ALTER ROLE grafana_ro SET statement_timeout = '5s';
ALTER ROLE grafana_ro SET search_path = grafana;

-- Services connect as the owner (a superuser), so PUBLIC loses nothing they need.
SELECT format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database()) \gexec

CREATE SCHEMA IF NOT EXISTS grafana;

-- Seats per event right now. `over_capacity` is the U7 invariant (SOLD + HELD <= capacity) as a number.
CREATE OR REPLACE VIEW grafana.inventory AS
SELECT e.id                                              AS event_id,
       e.name                                            AS event_name,
       count(t.id)::int                                  AS capacity,
       count(t.id) FILTER (WHERE t.status = 'AVAILABLE')::int AS available,
       count(t.id) FILTER (WHERE t.status = 'HELD')::int      AS held,
       count(t.id) FILTER (WHERE t.status = 'SOLD')::int      AS sold,
       greatest(0, count(t.id) FILTER (WHERE t.status IN ('HELD', 'SOLD')) - count(t.id))::int AS over_capacity
FROM events e
LEFT JOIN tickets t ON t.event_id = e.id
GROUP BY e.id, e.name;

-- Oversell, counted from the bookings side, so it catches what the tickets table alone cannot. A ticket row points at
-- one hold, so every paid seat beyond the first for the same ticket shows up as a confirmed seat that is not SOLD to
-- its buyer:
--   confirmed_not_sold   a seat on a CONFIRMED booking that is not SOLD to that booking (sold again to someone else,
--                        or back on sale): the buyer paid for a seat they do not have. This is the oversell count.
--   seats_sold_twice     seats on two or more CONFIRMED bookings (each extra booking counts once); a subset of the
--                        above, shown so a double sale is easy to tell apart from a seat that went back on sale.
--   sold_without_booking a SOLD seat whose hold has no CONFIRMED booking (sold to nobody). Not oversell, but wrong.
-- oversold = confirmed_not_sold + over_capacity. It must stay 0.
CREATE OR REPLACE VIEW grafana.oversell AS
WITH confirmed AS (
  SELECT s.event_id, s.hold_id, unnest(s.ticket_ids) AS ticket_id
  FROM bookings b
  JOIN saga_state s ON s.hold_id = b.hold_id
  WHERE b.status = 'CONFIRMED'
),
per_seat AS (
  SELECT event_id, ticket_id, count(*) AS bookings FROM confirmed GROUP BY event_id, ticket_id
),
twice AS (
  SELECT event_id, sum(bookings - 1)::int AS n FROM per_seat WHERE bookings > 1 GROUP BY event_id
),
not_sold AS (
  SELECT c.event_id, count(*)::int AS n
  FROM confirmed c
  LEFT JOIN tickets t ON t.id::text = c.ticket_id AND t.hold_id = c.hold_id AND t.status = 'SOLD'
  WHERE t.id IS NULL
  GROUP BY c.event_id
),
no_booking AS (
  SELECT t.event_id, count(*)::int AS n
  FROM tickets t
  LEFT JOIN bookings b ON b.hold_id = t.hold_id AND b.status = 'CONFIRMED'
  WHERE t.status = 'SOLD' AND b.id IS NULL
  GROUP BY t.event_id
)
SELECT i.event_id,
       coalesce(twice.n, 0)      AS seats_sold_twice,
       coalesce(not_sold.n, 0)   AS confirmed_not_sold,
       coalesce(no_booking.n, 0) AS sold_without_booking,
       i.over_capacity,
       coalesce(not_sold.n, 0) + i.over_capacity AS oversold
FROM grafana.inventory i
LEFT JOIN twice      ON twice.event_id = i.event_id
LEFT JOIN not_sold   ON not_sold.event_id = i.event_id
LEFT JOIN no_booking ON no_booking.event_id = i.event_id;

-- Confirmed bookings over time (no user ids), for the "confirmed per minute" panel.
CREATE OR REPLACE VIEW grafana.confirmed_bookings AS
SELECT h.event_id, b.created_at
FROM bookings b
JOIN holds h ON h.id = b.hold_id
WHERE b.status = 'CONFIRMED';

-- Holds by final state (no user ids): how many sales converted, expired or were released.
CREATE OR REPLACE VIEW grafana.hold_outcomes AS
SELECT event_id, status, count(*)::int AS holds
FROM holds
GROUP BY event_id, status;

REVOKE ALL ON ALL TABLES IN SCHEMA grafana FROM PUBLIC;
GRANT USAGE ON SCHEMA grafana TO grafana_ro;
GRANT SELECT ON grafana.inventory, grafana.oversell, grafana.confirmed_bookings, grafana.hold_outcomes TO grafana_ro;
