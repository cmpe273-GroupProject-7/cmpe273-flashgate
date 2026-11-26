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

  for (const row of rows) {
    const key = `{evt:${row.id}}:avail`;

    await redis.hsetnx(key, 'available', row.available);
    await redis.hsetnx(key, 'held', row.held);
    await redis.hsetnx(key, 'sold', row.sold);
  }

  await redis.set('events:list', JSON.stringify({ events }));

  return events.length;
}
