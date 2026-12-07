import { countSeats, writeCounts } from './projector.js';

async function loadEvents(pool) {
  const { rows } = await pool.query(`
    SELECT id, name, venue, starts_at, price_cents
    FROM events
    ORDER BY starts_at, id
  `);

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    venue: row.venue,
    startsAt: row.starts_at.toISOString(),
    priceCents: row.price_cents,
  }));
}

export async function initializeReadModel(pool, redis, { count = countSeats } = {}) {
  const events = await loadEvents(pool);

  // Overwrite (not set-if-missing): Postgres is the source of truth, so every start replaces whatever the read
  // model held before, including counts that drifted while the projector was down. Each event is recounted the
  // same way the projector recounts it after a booking event, sections included (#134).
  for (const event of events) {
    await writeCounts(redis, event.id, await count(pool, event.id));
  }

  await redis.set('events:list', JSON.stringify({ events }));

  return events.length;
}

/**
 * Adds one event that was created after startup (admin page, #169): writes its seat counts, then rebuilds
 * `events:list` from Postgres. Other events' counts are left alone, so live bookings are not recounted.
 * Returns the number of events in the list, or null if the event is not in Postgres.
 */
export async function refreshEvent(pool, redis, eventId, { count = countSeats } = {}) {
  const events = await loadEvents(pool);
  if (!events.some((e) => e.id === eventId)) return null;
  await writeCounts(redis, eventId, await count(pool, eventId));
  await redis.set('events:list', JSON.stringify({ events }));
  return events.length;
}
