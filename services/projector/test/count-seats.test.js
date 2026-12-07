// countSeats against a real PostgreSQL (#134): the event total and the per-section counts come from one query.
// Skips when Postgres is not reachable, like the inventory tests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createPool, DEFAULT_DATABASE_URL } from '@flashgate/common';
import { countSeats } from '../src/projector.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
const SCHEMA = readFileSync(new URL('../../../contracts/db/schema.sql', import.meta.url), 'utf8');

let pool = null;

before(async () => {
  const candidate = createPool({ connectionString: DATABASE_URL, max: 2, connectionTimeoutMillis: 2000 });
  candidate.on('error', () => {});
  let client;
  try {
    client = await candidate.connect();
  } catch {
    await candidate.end();
    return;
  }
  try {
    // Same lock as the other services' test helpers: test files load the schema in parallel.
    await client.query('SELECT pg_advisory_lock(273001)');
    await client.query(SCHEMA);
  } finally {
    await client.query('SELECT pg_advisory_unlock(273001)').catch(() => {});
    client.release();
  }
  pool = candidate;
});

after(async () => {
  if (pool) await pool.end();
});

function requirePostgres(t) {
  if (!pool) {
    t.skip(`Postgres unavailable at ${DATABASE_URL}`);
    return false;
  }
  return true;
}

async function newEvent() {
  const eventId = `evt-proj-${randomBytes(4).toString('hex')}`;
  await pool.query(
    `INSERT INTO events (id, name, venue, starts_at) VALUES ($1, 'Projector test', 'Hall', now() + interval '1 day')`,
    [eventId],
  );
  return eventId;
}

async function addSection(eventId, key, { tier, priceCents, sortOrder, mapShapeId = null, viewImage = null }) {
  const id = `${eventId}:${key}`;
  await pool.query(
    `INSERT INTO sections (id, event_id, name, tier, price_cents, map_shape_id, view_image, sort_order)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, eventId, key, tier, priceCents, mapShapeId, viewImage, sortOrder],
  );
  return id;
}

// Adds `n` tickets to a section (or none) with the given status.
async function addTickets(eventId, sectionId, status, n, prefix) {
  await pool.query(
    `INSERT INTO tickets (event_id, seat_label, status, section_id)
     SELECT $1, $2 || '-' || g, $3, $4 FROM generate_series(1, $5::int) g`,
    [eventId, prefix, status, sectionId, n],
  );
}

test('totals and per-section counts come from one recount and add up', async (t) => {
  if (!requirePostgres(t)) return;
  const eventId = await newEvent();
  const upper = await addSection(eventId, 'upper', { tier: 'Upper', priceCents: 5000, sortOrder: 2, viewImage: '/views/upper.jpg' });
  const floor = await addSection(eventId, 'floor', { tier: 'Floor', priceCents: 12000, sortOrder: 1, mapShapeId: 'floor' });
  await addTickets(eventId, floor, 'AVAILABLE', 3, 'F');
  await addTickets(eventId, floor, 'SOLD', 2, 'FS');
  await addTickets(eventId, upper, 'AVAILABLE', 4, 'U');
  await addTickets(eventId, upper, 'HELD', 1, 'UH');

  const seats = await countSeats(pool, eventId);

  assert.deepEqual(seats, {
    available: 7,
    held: 1,
    sold: 2,
    sections: [
      { id: floor, name: 'floor', tier: 'Floor', priceCents: 12000, mapShapeId: 'floor', viewImage: null, available: 3, held: 0, sold: 2 },
      { id: upper, name: 'upper', tier: 'Upper', priceCents: 5000, mapShapeId: null, viewImage: '/views/upper.jpg', available: 4, held: 1, sold: 0 },
    ],
  }, 'sections in sort_order, totals equal the sum of the sections');
});

test('an event without sections keeps its totals and gets sections: []', async (t) => {
  if (!requirePostgres(t)) return;
  const eventId = await newEvent();
  await addTickets(eventId, null, 'AVAILABLE', 5, 'GA');
  await addTickets(eventId, null, 'SOLD', 1, 'GS');

  assert.deepEqual(await countSeats(pool, eventId), { available: 5, held: 0, sold: 1, sections: [] });
});

test('seats without a section count in the total only; a section with no seats shows zeros', async (t) => {
  if (!requirePostgres(t)) return;
  const eventId = await newEvent();
  const box = await addSection(eventId, 'box', { tier: 'VIP', priceCents: 30000, sortOrder: 1 });
  await addTickets(eventId, null, 'AVAILABLE', 2, 'GA');

  assert.deepEqual(await countSeats(pool, eventId), {
    available: 2,
    held: 0,
    sold: 0,
    sections: [
      { id: box, name: 'box', tier: 'VIP', priceCents: 30000, mapShapeId: null, viewImage: null, available: 0, held: 0, sold: 0 },
    ],
  });
});

test('an event with no tickets at all counts zero', async (t) => {
  if (!requirePostgres(t)) return;
  const eventId = await newEvent();

  assert.deepEqual(await countSeats(pool, eventId), { available: 0, held: 0, sold: 0, sections: [] });
});

test('the demo seed splits evt-demo-1 into three tiers covering all 500 seats', async (t) => {
  if (!requirePostgres(t)) return;
  const seats = await countSeats(pool, 'evt-demo-1');

  assert.deepEqual(seats.sections.map((s) => [s.id, s.tier, s.priceCents]), [
    ['evt-demo-1:floor', 'Floor', 12000],
    ['evt-demo-1:lower', 'Lower', 8000],
    ['evt-demo-1:upper', 'Upper', 5000],
  ]);
  const seatsIn = (s) => s.available + s.held + s.sold;
  assert.deepEqual(seats.sections.map(seatsIn), [100, 200, 200]);
  assert.equal(seatsIn(seats), 500, 'every demo seat is in exactly one section');
});
