import { countSeats, writeCounts } from './projector.js';

export async function initializeReadModel(pool, redis, { count = countSeats } = {}) {
  const { rows } = await pool.query(`
    SELECT id, name, venue, starts_at, price_cents
    FROM events
    ORDER BY starts_at, id
  `);

  const events = rows.map((row) => ({
    id: row.id,
    name: row.name,
    venue: row.venue,
    startsAt: row.starts_at.toISOString(),
    priceCents: row.price_cents,
  }));

  // Overwrite (not set-if-missing): Postgres is the source of truth, so every start replaces whatever the read
  // model held before, including counts that drifted while the projector was down. Each event is recounted the
  // same way the projector recounts it after a booking event, sections included (#134).
  for (const event of events) {
    await writeCounts(redis, event.id, await count(pool, event.id));
  }

  await redis.set('events:list', JSON.stringify({ events }));

  return events.length;
}
