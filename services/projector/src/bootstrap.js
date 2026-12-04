export async function initializeReadModel(pool, redis) {
  const { rows } = await pool.query(`
    SELECT
      e.id,
      e.name,
      e.venue,
      e.starts_at,
      e.price_cents,
      COUNT(t.id) FILTER (WHERE t.status = 'AVAILABLE') AS available,
      COUNT(t.id) FILTER (WHERE t.status = 'HELD') AS held,
      COUNT(t.id) FILTER (WHERE t.status = 'SOLD') AS sold
    FROM events e
    LEFT JOIN tickets t ON t.event_id = e.id
    GROUP BY e.id, e.name, e.venue, e.starts_at, e.price_cents
    ORDER BY e.starts_at, e.id
  `);

  const events = rows.map((row) => ({
    id: row.id,
    name: row.name,
    venue: row.venue,
    startsAt: row.starts_at.toISOString(),
    priceCents: row.price_cents,
  }));

  // Overwrite (not set-if-missing): Postgres is the source of truth, so every start replaces whatever the read
  // model held before, including counts that drifted while the projector was down.
  for (const row of rows) {
    await redis.hset(`{evt:${row.id}}:avail`, 'available', row.available, 'held', row.held, 'sold', row.sold);
  }

  await redis.set('events:list', JSON.stringify({ events }));

  return events.length;
}
