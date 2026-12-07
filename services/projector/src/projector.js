const EVENT_ID_PATTERN = /^[A-Za-z0-9_.@-]{1,64}$/;

const SUPPORTED = new Set(['booking-created', 'booking-confirmed', 'inventory-released']);

// Postgres is the source of truth for seats; the read model holds a copy of its counts.
// One statement gives the event's total (the ROLLUP row) and one row per section (#134), from the same snapshot,
// so the section counts always add up to the total. The FULL JOIN keeps sections that have no tickets yet.
const COUNT_SEATS = `
  WITH counts AS (
    SELECT
      GROUPING(t.section_id)::int AS is_total,
      t.section_id,
      COUNT(*) FILTER (WHERE t.status = 'AVAILABLE')::int AS available,
      COUNT(*) FILTER (WHERE t.status = 'HELD')::int AS held,
      COUNT(*) FILTER (WHERE t.status = 'SOLD')::int AS sold
    FROM tickets t
    WHERE t.event_id = $1
    GROUP BY ROLLUP (t.section_id)
  )
  SELECT
    COALESCE(c.is_total, 0) AS is_total,
    COALESCE(c.section_id, s.id) AS section_id,
    COALESCE(c.available, 0) AS available,
    COALESCE(c.held, 0) AS held,
    COALESCE(c.sold, 0) AS sold,
    s.name, s.tier, s.price_cents, s.map_shape_id, s.view_image
  FROM counts c
  FULL JOIN (SELECT * FROM sections WHERE event_id = $1) s ON s.id = c.section_id
  ORDER BY s.sort_order, s.id`;

/**
 * Reads the true seat counts for one event from Postgres:
 * `{ available, held, sold, sections: [{ id, name, tier, priceCents, mapShapeId, viewImage, available, held, sold }] }`.
 * Seats without a section count in the total only; an event without sections gets `sections: []`.
 */
export async function countSeats(pool, eventId) {
  const { rows } = await pool.query(COUNT_SEATS, [eventId]);
  const total = rows.find((row) => row.is_total === 1) ?? { available: 0, held: 0, sold: 0 };
  const sections = rows
    .filter((row) => row.is_total === 0 && row.section_id !== null && row.name !== null)
    .map((row) => ({
      id: row.section_id,
      name: row.name,
      tier: row.tier,
      priceCents: row.price_cents,
      mapShapeId: row.map_shape_id,
      viewImage: row.view_image,
      available: row.available,
      held: row.held,
      sold: row.sold,
    }));
  return { available: total.available, held: total.held, sold: total.sold, sections };
}

/**
 * Writes one event's counts to `{evt:<eventId>}:avail`. One HSET with every field is atomic, so readers never
 * see the total from one recount and the sections from another.
 */
export function writeCounts(redis, eventId, seats) {
  return redis.hset(
    `{evt:${eventId}}:avail`,
    'available', seats.available,
    'held', seats.held,
    'sold', seats.sold,
    'sections', JSON.stringify(seats.sections ?? []),
  );
}

/**
 * Projects one booking/inventory event into `{evt:<eventId>}:avail`.
 *
 * Instead of adding +1/-1 per event, the event tells us WHICH event's seats changed, and we write that event's
 * current counts from Postgres. That makes the read model:
 * - order independent: the three topics are not ordered against each other, so a booking-confirmed can arrive
 *   before its booking-created; a delta would go negative, a recount cannot;
 * - safe to replay and to receive twice: a recount gives the same answer however often it runs, so starting from
 *   the beginning of the topics (fresh consumer group) or redelivery after a crash changes nothing;
 * - self-healing: any drift is corrected by the next event for that concert.
 * The cost is one small indexed query per event.
 */
export async function applyBookingEvent(redis, event, { pool, count = countSeats } = {}) {
  const { eventId: messageId, type, payload } = event;

  if (!SUPPORTED.has(type)) {
    throw new Error(`Unsupported event type: ${type}`);
  }

  if (
    typeof messageId !== 'string' ||
    !payload ||
    typeof payload.eventId !== 'string' ||
    !EVENT_ID_PATTERN.test(payload.eventId) ||
    !Array.isArray(payload.ticketIds) ||
    payload.ticketIds.length === 0 ||
    !payload.ticketIds.every((id) => typeof id === 'string')
  ) {
    throw new Error('Invalid projector event payload');
  }

  const eventId = payload.eventId;
  const seats = await count(pool, eventId);
  await writeCounts(redis, eventId, seats);

  return 'applied';
}
