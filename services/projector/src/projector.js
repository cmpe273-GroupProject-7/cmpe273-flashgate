const EVENT_ID_PATTERN = /^[A-Za-z0-9_.@-]{1,64}$/;

const SUPPORTED = new Set(['booking-created', 'booking-confirmed', 'inventory-released']);

// Postgres is the source of truth for seats; the read model holds a copy of its counts.
const COUNT_SEATS = `
  SELECT
    COUNT(*) FILTER (WHERE status = 'AVAILABLE')::int AS available,
    COUNT(*) FILTER (WHERE status = 'HELD')::int AS held,
    COUNT(*) FILTER (WHERE status = 'SOLD')::int AS sold
  FROM tickets
  WHERE event_id = $1`;

/** Reads the true seat counts for one event from Postgres. */
export async function countSeats(pool, eventId) {
  const { rows: [row] } = await pool.query(COUNT_SEATS, [eventId]);
  return row;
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

  // One HSET with all three fields is atomic, so readers never see a half-updated count.
  await redis.hset(`{evt:${eventId}}:avail`, 'available', seats.available, 'held', seats.held, 'sold', seats.sold);

  return 'applied';
}
