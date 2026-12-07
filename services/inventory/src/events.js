import { withTransaction } from '@flashgate/common';
import { InventoryError } from './store.js';

/**
 * Create an event and its seats (admin page, #169). The events row and its general-admission tickets
 * (GA-1..GA-n, the same shape as contracts/db/seed-events.sql) are inserted in one transaction, so a failure never
 * leaves an event without seats. Only the gateway calls this, after checking that the caller is an admin.
 */

const ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/;
export const MAX_SEATS = 5000;
export const MAX_PRICE_CENTS = 1_000_000;

const bad = (field, message) => new InventoryError(400, 'bad_request', `${field}: ${message}`);

/** "Taylor Swift Live!" -> "evt-taylor-swift-live" */
export function slugId(name) {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56);
  return `evt-${slug || 'event'}`;
}

function text(value, field, max) {
  if (typeof value !== 'string' || !value.trim()) throw bad(field, 'required');
  if (value.trim().length > max) throw bad(field, `at most ${max} characters`);
  return value.trim();
}

function wholeNumber(value, field, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw bad(field, `a whole number from ${min} to ${max}`);
  return value;
}

/** Validates the request body; returns the cleaned event or throws a 400. */
export function parseNewEvent(body = {}, { now = Date.now() } = {}) {
  const name = text(body.name, 'name', 120);
  const venue = text(body.venue, 'venue', 120);
  const startsAt = new Date(body.startsAt);
  if (typeof body.startsAt !== 'string' || Number.isNaN(startsAt.getTime())) throw bad('startsAt', 'a date and time');
  if (startsAt.getTime() <= now) throw bad('startsAt', 'must be in the future');
  const priceCents = wholeNumber(body.priceCents, 'priceCents', 0, MAX_PRICE_CENTS);
  const seats = wholeNumber(body.seats, 'seats', 1, MAX_SEATS);
  const id = body.id === undefined || body.id === '' ? slugId(name) : body.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) throw bad('id', 'letters, digits and _ . @ - only, at most 64');
  return { id, name, venue, startsAt, priceCents, seats };
}

export async function createEvent(pool, body, opts) {
  const e = parseNewEvent(body, opts);
  return withTransaction(pool, async (tx) => {
    const { rowCount } = await tx.query(
      `INSERT INTO events (id, name, venue, starts_at, price_cents) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
      [e.id, e.name, e.venue, e.startsAt, e.priceCents],
    );
    if (rowCount === 0) throw new InventoryError(409, 'event_exists', `an event with id ${e.id} already exists`);
    await tx.query(
      `INSERT INTO tickets (event_id, seat_label) SELECT $1, 'GA-' || g FROM generate_series(1, $2::int) g`,
      [e.id, e.seats],
    );
    return { id: e.id, name: e.name, venue: e.venue, startsAt: e.startsAt.toISOString(), priceCents: e.priceCents, seats: e.seats };
  });
}
