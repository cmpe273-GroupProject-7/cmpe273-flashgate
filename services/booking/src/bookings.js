import { createHash } from 'node:crypto';
import { withTransaction } from '@flashgate/common';

/**
 * Booking commands (contracts/openapi/booking.yaml): reserve, pay, status, and the user's bookings list.
 *
 * Reserve = inventory hold over HTTP, then the `booking-created` outbox row in booking's own transaction.
 * The two cannot share one DB transaction (inventory commits the hold itself), so every id is derived from the
 * request instead of generated:
 *
 *   holdId              = uuid(user, Idempotency-Key)  -> a retry asks inventory for the *same* hold, which it replays
 *   booking-created id  = uuid(holdId)                 -> the outbox insert is ON CONFLICT DO NOTHING
 *
 * So a crash between the two steps is repaired by the client's retry (the gateway lets a same-key retry through),
 * and a hold nobody retries is returned to the pool by the expiry worker (J4). Retries never hold twice or emit twice.
 * `idem:reserve:<userId>:<key>` in Redis only caches the response so a replay skips inventory and the DB.
 *
 * Pay = one transaction: lock the hold, HELD -> PAYMENT_PENDING, insert `payment-requested` with id
 * uuid(holdId, Idempotency-Key). A repeat with the same key finds its own event and returns 202 again.
 */

const ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY_RE = /^[!-~]{1,200}$/; // printable ASCII, no spaces (same rule as the gateway)
const QUEUE_TOKEN_RE = /^[A-Za-z0-9_.-]{1,256}$/; // the waiting room's queue token (base64url parts joined by '.')
export const MAX_QUANTITY = 4;
export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 100;

/**
 * The index GET /bookings reads (same statement as contracts/db/schema.sql). The AWS database outlives deploys and
 * initdb never re-runs schema.sql there, so booking creates it at startup (CREATE INDEX IF NOT EXISTS is a no-op
 * once it exists).
 */
export const LIST_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS holds_user_idx ON holds (user_id, created_at DESC)';

export class BookingError extends Error {
  /** @param {number} status HTTP status  @param {string} code JSON `error` field */
  constructor(status, code, message = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const bad = (message) => new BookingError(400, 'bad_request', message);
const notFound = (holdId) => new BookingError(404, 'hold_not_found', `no hold ${holdId}`);

/** A stable UUID (RFC 9562 version 8 layout) from a SHA-256 of the parts. */
export function deterministicUuid(...parts) {
  const h = createHash('sha256').update(parts.join('\u0000')).digest();
  h[6] = (h[6] & 0x0f) | 0x80;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export const holdIdFor = (userId, idempotencyKey) => deterministicUuid('hold', userId, idempotencyKey);
export const bookingCreatedEventId = (holdId) => deterministicUuid('booking-created', holdId);
export const paymentRequestedEventId = (holdId, idempotencyKey) => deterministicUuid('payment-requested', holdId, idempotencyKey);
export const reserveIdemKey = (userId, idempotencyKey) => `idem:reserve:${userId}:${idempotencyKey}`;

function checkKey(idempotencyKey) {
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    throw bad('Idempotency-Key header is required (1-200 printable characters)');
  }
}

export class BookingService {
  /**
   * @param {{ pool: import('pg').Pool, redis: import('ioredis').Redis, inventoryUrl: string, holdTtlSeconds?: number,
   *           inventoryTimeoutMs?: number, idempotencyTtlSeconds?: number,
   *           track?: (operation: string, fn: () => Promise<any>) => Promise<any> }} deps
   *   `track` is `createDbMetrics(registry).track` (contracts/metrics.md).
   */
  constructor({ pool, redis, inventoryUrl, holdTtlSeconds = 300, inventoryTimeoutMs = 3000, idempotencyTtlSeconds = 86400, track = (_op, fn) => fn() }) {
    this.pool = pool;
    this.redis = redis;
    this.inventoryUrl = inventoryUrl;
    this.holdTtlSeconds = holdTtlSeconds;
    this.inventoryTimeoutMs = inventoryTimeoutMs;
    this.idempotencyTtlSeconds = idempotencyTtlSeconds;
    this.track = track;
  }

  /** Transaction timed as `operation`; business outcomes roll back but are not counted as DB errors. */
  async #run(operation, fn) {
    const out = await this.track(operation, async () => {
      try {
        return await withTransaction(this.pool, fn);
      } catch (err) {
        if (err instanceof BookingError) return err;
        throw err;
      }
    });
    if (out instanceof BookingError) throw out;
    return out;
  }

  /**
   * POST /bookings/reserve. Returns `{ status: 201, body: { holdId, ticketIds, expiresAt }, replayed }`.
   * `queueToken` (X-Admission-Queue-Token from the gateway) only rides along in booking-created, so the saga can
   * free the user's admission slot when the booking ends (#117). Missing or malformed -> left out, never an error:
   * the slot then times out by itself.
   * @param {{ eventId: string, userId: string, quantity: number, idempotencyKey: string, queueToken?: string }} req
   */
  async reserve({ eventId, userId, quantity, idempotencyKey, queueToken }) {
    checkKey(idempotencyKey);
    if (typeof eventId !== 'string' || !ID_RE.test(eventId)) throw bad(`eventId must match ${ID_RE}`);
    if (typeof userId !== 'string' || !ID_RE.test(userId)) throw bad(`userId must match ${ID_RE}`);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) throw bad(`quantity must be an integer 1-${MAX_QUANTITY}`);

    const cacheKey = reserveIdemKey(userId, idempotencyKey);
    const cached = await this.redis.get(cacheKey);
    if (cached) {
      const { request, body } = JSON.parse(cached);
      if (request.eventId !== eventId || request.quantity !== quantity) {
        throw new BookingError(409, 'idempotency_key_conflict', 'Idempotency-Key was already used for a different reservation');
      }
      return { status: 201, body, replayed: true };
    }

    const holdId = holdIdFor(userId, idempotencyKey);
    const hold = await this.#holdAtInventory({ eventId, userId, quantity, holdId });
    if (hold.status === 'RELEASED' || hold.status === 'EXPIRED') {
      // A late retry of a reservation whose hold is already gone: report it rather than pretend it is still held.
      throw new BookingError(409, 'hold_not_active', `hold is ${hold.status}`);
    }

    await this.#run('reserve_txn', async (tx) => {
      const { rows: [event] } = await tx.query('SELECT price_cents FROM events WHERE id = $1', [eventId]);
      const payload = {
        holdId,
        eventId,
        userId,
        ticketIds: hold.ticketIds,
        amountCents: event.price_cents * hold.ticketIds.length,
        expiresAt: hold.expiresAt,
        ...(typeof queueToken === 'string' && QUEUE_TOKEN_RE.test(queueToken) ? { queueToken } : {}),
      };
      await tx.query(
        `INSERT INTO outbox (event_id, topic, key, payload) VALUES ($1, 'booking-created', $2, $3)
         ON CONFLICT (event_id) DO NOTHING`,
        [bookingCreatedEventId(holdId), holdId, payload],
      );
    });

    const body = { holdId, ticketIds: hold.ticketIds, expiresAt: hold.expiresAt };
    await this.redis.set(cacheKey, JSON.stringify({ request: { eventId, quantity }, body }), 'EX', this.idempotencyTtlSeconds);
    return { status: 201, body, replayed: hold.replayed };
  }

  /** POST /inventory/holds; maps inventory's answers onto booking's error codes. */
  async #holdAtInventory({ eventId, userId, quantity, holdId }) {
    let res;
    let body;
    try {
      res = await fetch(`${this.inventoryUrl}/inventory/holds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, userId, quantity, holdId, ttlSeconds: this.holdTtlSeconds }),
        signal: AbortSignal.timeout(this.inventoryTimeoutMs),
      });
      body = await res.json();
    } catch (err) {
      throw new BookingError(503, 'inventory_unavailable', err.name === 'TimeoutError' ? 'inventory timed out' : 'inventory unreachable');
    }
    if (res.status === 201 || res.status === 200) return { ...body, replayed: res.status === 200 };
    if ([400, 404, 409].includes(res.status)) throw new BookingError(res.status, body.error ?? 'inventory_error', body.message);
    throw new BookingError(503, 'inventory_unavailable', `inventory answered ${res.status}`);
  }

  /**
   * POST /bookings/{holdId}/pay. Returns `{ status: 202, body: { holdId, status: 'PAYMENT_PENDING' }, replayed }`.
   * @param {string} holdId
   * `userId` is the signed-in user the gateway passes as X-User-Id (#77): someone else's hold is answered
   * like a missing one, so a holdId alone is no longer enough to pay for or look at another user's booking.
   * @param {{ idempotencyKey: string, paymentMethod: string, userId?: string }} req
   */
  async pay(holdId, { idempotencyKey, paymentMethod, userId }) {
    checkKey(idempotencyKey);
    if (typeof paymentMethod !== 'string' || paymentMethod.length < 1 || paymentMethod.length > 100) {
      throw bad('paymentMethod is required (e.g. tok_visa)');
    }
    if (typeof holdId !== 'string' || !UUID_RE.test(holdId)) throw notFound(holdId);
    const eventId = paymentRequestedEventId(holdId, idempotencyKey);

    return this.#run('pay_txn', async (tx) => {
      const { rows: [hold] } = await tx.query(
        `SELECT id, event_id, user_id, status, expires_at <= now() AS expired FROM holds WHERE id = $1 FOR UPDATE`,
        [holdId],
      );
      if (!hold || (userId && hold.user_id !== userId)) throw notFound(holdId);

      if (hold.status !== 'HELD') {
        // Already moved on: fine if *this* key started the payment, otherwise it is a second payment attempt.
        const { rowCount } = await tx.query('SELECT 1 FROM outbox WHERE event_id = $1', [eventId]);
        if (rowCount) return { status: 202, body: { holdId, status: 'PAYMENT_PENDING' }, replayed: true };
        throw new BookingError(409, 'hold_not_payable', `hold is ${hold.status}`);
      }
      if (hold.expired) throw new BookingError(409, 'hold_expired', 'hold expired before payment started');

      const { rows: [price] } = await tx.query(
        `SELECT e.price_cents * count(t.id)::int AS amount_cents
         FROM events e LEFT JOIN tickets t ON t.hold_id = $1 AND t.status = 'HELD'
         WHERE e.id = $2 GROUP BY e.price_cents`,
        [holdId, hold.event_id],
      );
      await tx.query(`UPDATE holds SET status = 'PAYMENT_PENDING' WHERE id = $1`, [holdId]);
      await tx.query(
        `INSERT INTO outbox (event_id, topic, key, payload) VALUES ($1, 'payment-requested', $2, $3)`,
        [eventId, holdId, {
          holdId,
          eventId: hold.event_id,
          userId: hold.user_id,
          amountCents: price.amount_cents,
          paymentMethod,
          idempotencyKey,
        }],
      );
      return { status: 202, body: { holdId, status: 'PAYMENT_PENDING' }, replayed: false };
    });
  }

  /**
   * GET /bookings (#168): the signed-in user's holds, newest first, for the profile page. Each one carries its
   * event, its seats and what it costs. Seats and amount come from the hold's `booking-created` outbox row (the
   * amount reserve computed), because a released or expired hold no longer owns its tickets; seat labels and
   * sections are looked up by ticket id. `userId` is X-User-Id from the gateway; there is no other way to name one.
   * @param {{ userId: string, limit?: number|string }} req
   */
  async listForUser({ userId, limit } = {}) {
    if (typeof userId !== 'string' || !ID_RE.test(userId)) throw new BookingError(401, 'sign_in_required', 'sign in to see your bookings');
    const n = limit === undefined || limit === '' ? DEFAULT_LIST_LIMIT : Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIST_LIMIT) throw bad(`limit must be an integer 1-${MAX_LIST_LIMIT}`);

    return this.track('list_bookings', async () => {
      const { rows: holds } = await this.pool.query(
        `SELECT h.id, h.event_id, h.status, h.created_at, h.expires_at,
                e.name AS event_name, e.venue, e.starts_at, e.price_cents
         FROM holds h JOIN events e ON e.id = h.event_id
         WHERE h.user_id = $1
         ORDER BY h.created_at DESC, h.id
         LIMIT $2`,
        [userId, n],
      );
      if (!holds.length) return { bookings: [] };

      const { rows: created } = await this.pool.query(
        `SELECT key, payload FROM outbox WHERE event_id = ANY($1::uuid[]) AND topic = 'booking-created'`,
        [holds.map((h) => bookingCreatedEventId(h.id))],
      );
      const payloadOf = new Map(created.map((r) => [r.key, r.payload]));
      const ticketIds = [...new Set(created.flatMap((r) => (r.payload.ticketIds ?? []).map(String)))].filter((id) => /^\d{1,18}$/.test(id));
      const { rows: seats } = ticketIds.length ? await this.pool.query(
        `SELECT t.id::text AS id, t.seat_label, s.name AS section, s.tier, s.price_cents
         FROM tickets t LEFT JOIN sections s ON s.id = t.section_id
         WHERE t.id = ANY($1::bigint[])`,
        [ticketIds],
      ) : { rows: [] };
      const seatOf = new Map(seats.map((r) => [r.id, r]));

      return {
        bookings: holds.map((h) => {
          const payload = payloadOf.get(h.id);
          const tickets = (payload?.ticketIds ?? []).map((id) => {
            const seat = seatOf.get(String(id));
            return { ticketId: String(id), seat: seat?.seat_label ?? null, section: seat?.section ?? null, tier: seat?.tier ?? null };
          });
          const quantity = tickets.length;
          return {
            holdId: h.id,
            status: h.status,
            createdAt: h.created_at.toISOString(),
            expiresAt: h.expires_at.toISOString(),
            event: { id: h.event_id, name: h.event_name, venue: h.venue, startsAt: h.starts_at.toISOString() },
            quantity,
            tickets,
            amountCents: typeof payload?.amountCents === 'number' ? payload.amountCents : h.price_cents * quantity,
          };
        }),
      };
    });
  }

  /** GET /bookings/{holdId} -> `{ holdId, status }`. With `userId` (X-User-Id), only the owner sees it. */
  async get(holdId, { userId } = {}) {
    if (typeof holdId !== 'string' || !UUID_RE.test(holdId)) throw notFound(holdId);
    const { rows: [hold] } = await this.track('get_booking', () => this.pool.query('SELECT id, status, user_id FROM holds WHERE id = $1', [holdId]));
    if (!hold || (userId && hold.user_id !== userId)) throw notFound(holdId);
    return { holdId: hold.id, status: hold.status };
  }
}
