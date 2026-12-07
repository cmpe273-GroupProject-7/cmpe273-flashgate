/**
 * Validation for admin event creation (#169). InventoryStore.createEvent (store.js) uses it and turns an invalid
 * field into 400 bad_request; this file has no database code.
 */

const ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/;
export const MAX_SEATS = 5000;
export const MAX_PRICE_CENTS = 1_000_000;

export class InvalidEvent extends Error {}
const bad = (field, message) => new InvalidEvent(`${field}: ${message}`);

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
