import { randomUUID } from 'node:crypto';
import { withTransaction } from '@flashgate/common';

/**
 * Ticket holds in PostgreSQL (contracts/db/schema.sql). A hold can never oversell and is all-or-nothing:
 *
 *   1. INSERT the holds row (ON CONFLICT DO NOTHING: a retried holdId replays instead of holding twice)
 *   2. SELECT <quantity> AVAILABLE tickets ... FOR UPDATE SKIP LOCKED: concurrent holds lock disjoint rows
 *      instead of queueing behind the same seats
 *   3. fewer rows than asked -> throw -> ROLLBACK (the holds row goes too) -> 409 sold_out
 *   4. otherwise mark those tickets HELD with hold_id and COMMIT
 *
 * confirm/release lock the holds row first (SELECT ... FOR UPDATE), so calls on one hold run one at a time
 * and a repeated call is a no-op. Ticket status: AVAILABLE -> HELD -> SOLD, or HELD -> AVAILABLE on release.
 * Confirm also writes the hold's one `bookings` row (with the saga's paymentId) in the same transaction.
 *
 * Every release (saga, cancel, or the expiry worker's EXPIRED) writes one `inventory-released` outbox row in the same
 * transaction that frees the seats; the hold row lock plus the terminal RELEASED/EXPIRED status make it exactly one.
 * The worker picks expired HELD holds with FOR UPDATE SKIP LOCKED, so several inventory replicas can run it at once.
 *
 * extend (#141) moves a HELD hold's expires_at back once, under the same row lock, and marks holds.extended_at.
 * Only extend reads that column, so a database that predates it still holds, confirms, releases and expires.
 */

const ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_QUANTITY = 4;
export const MAX_TTL_SECONDS = 3600;
// "Extend +60s" (#141): how far one extension moves expires_at. A hold can be extended once.
export const EXTEND_SECONDS = 60;
// The inventory-released reasons; the saga sends PAYMENT_FAILED / PAYMENT_TIMEOUT (contracts/events/README.md).
export const RELEASE_REASONS = ['PAYMENT_FAILED', 'PAYMENT_TIMEOUT', 'EXPIRED', 'CANCELLED'];

export class InventoryError extends Error {
  /** @param {number} status HTTP status  @param {string} code JSON `error` field */
  constructor(status, code, message = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const bad = (message) => new InventoryError(400, 'bad_request', message);
const notFound = (holdId) => new InventoryError(404, 'hold_not_found', `no hold ${holdId}`);
const byNumber = (a, b) => Number(a) - Number(b);

const VIEW_SQL = `
  SELECT h.id, h.event_id, h.user_id, h.status, h.expires_at,
         COALESCE(array_agg(t.id ORDER BY t.id) FILTER (WHERE t.id IS NOT NULL), '{}') AS ticket_ids
  FROM holds h LEFT JOIN tickets t ON t.hold_id = h.id
  WHERE h.id = $1
  GROUP BY h.id`;

function toView(row, ticketIds = row.ticket_ids) {
  return {
    holdId: row.id,
    eventId: row.event_id,
    userId: row.user_id,
    status: row.status,
    ticketIds: ticketIds.map(String),
    expiresAt: row.expires_at.toISOString(),
  };
}

/**
 * Free a locked HELD/PAYMENT_PENDING hold's seats, end the hold and write `inventory-released` (inner payload only,
 * contracts/events/README.md). Returns the payload plus the new status.
 */
async function releaseLocked(tx, hold, reason) {
  const { rows } = await tx.query(
    `UPDATE tickets SET status = 'AVAILABLE', hold_id = NULL WHERE hold_id = $1 AND status = 'HELD' RETURNING id`,
    [hold.id],
  );
  const status = reason === 'EXPIRED' ? 'EXPIRED' : 'RELEASED';
  await tx.query('UPDATE holds SET status = $2 WHERE id = $1', [hold.id, status]);
  const ticketIds = rows.map((r) => String(r.id)).sort(byNumber);
  await tx.query(
    `INSERT INTO outbox (event_id, topic, key, payload) VALUES ($1, 'inventory-released', $2, $3)`,
    [randomUUID(), hold.id, { holdId: hold.id, eventId: hold.event_id, ticketIds, reason, userId: hold.user_id }],
  );
  return { holdId: hold.id, eventId: hold.event_id, status, reason, ticketIds };
}

const EXTENSION_COLUMN_LOCK = 273008;
const UNDEFINED_COLUMN = '42703';

/**
 * Add holds.extended_at (#141) if this database predates it. Postgres runs contracts/db/schema.sql only when it
 * initialises an empty volume, so a long-lived database (the AWS one) gets the column from here instead: at start-up,
 * and again from extend if the column is still missing. Adding a nullable column without a default only changes the
 * catalog; the lock timeout keeps it from stalling holds behind a long transaction (it then fails and is retried
 * later). Returns true if it changed the table.
 * @param {import('pg').Pool} pool
 */
export async function ensureExtensionColumn(pool) {
  const have = async (q) => (await q.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'holds' AND column_name = 'extended_at'`,
  )).rowCount === 1;
  if (await have(pool)) return false; // the usual case: no ALTER, no lock
  return withTransaction(pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [EXTENSION_COLUMN_LOCK]); // replicas starting together
    if (await have(tx)) return false;
    await tx.query("SET LOCAL lock_timeout = '5s'");
    await tx.query('ALTER TABLE holds ADD COLUMN IF NOT EXISTS extended_at TIMESTAMPTZ');
    return true;
  });
}

async function lockHold(tx, holdId) {
  const { rows } = await tx.query(
    `SELECT id, event_id, user_id, status, expires_at, expires_at <= now() AS expired
     FROM holds WHERE id = $1 FOR UPDATE`,
    [holdId],
  );
  if (!rows[0]) throw notFound(holdId);
  return rows[0];
}

export class InventoryStore {
  /**
   * @param {import('pg').Pool} pool
   * @param {{ holdTtlSeconds?: number, extendSeconds?: number,
   *           track?: (operation: string, fn: () => Promise<any>) => Promise<any> }} [opts]
   *   `track` is `createDbMetrics(registry).track` (contracts/metrics.md).
   */
  constructor(pool, { holdTtlSeconds = 300, extendSeconds = EXTEND_SECONDS, track = (_operation, fn) => fn() } = {}) {
    this.pool = pool;
    this.holdTtlSeconds = holdTtlSeconds;
    this.extendSeconds = extendSeconds;
    this.track = track;
  }

  /**
   * Run `fn` in a transaction, timed as `operation`. Business outcomes (sold out, not found, ...) still roll
   * back but are not counted in db_query_errors_total: admission reads that counter as DB distress.
   * Every transaction here only touches Postgres, so a deadlock victim (e.g. hold vs. a schema migration or another
   * replica's expiry run) is retried instead of surfacing as a 503.
   */
  async #run(operation, fn) {
    const out = await this.track(operation, async () => {
      try {
        return await withTransaction(this.pool, fn, { retries: 3 });
      } catch (err) {
        if (err instanceof InventoryError) return err;
        throw err;
      }
    });
    if (out instanceof InventoryError) throw out;
    return out;
  }

  /**
   * Hold `quantity` tickets for `ttlSeconds`. Returns the hold plus `replayed: true` when `holdId` already existed.
   * @param {{ eventId: string, userId: string, quantity: number, holdId: string, ttlSeconds?: number, idempotencyKey?: string }} req
   */
  async hold({ eventId, userId, quantity, holdId, ttlSeconds = this.holdTtlSeconds, idempotencyKey = holdId } = {}) {
    if (typeof eventId !== 'string' || !ID_RE.test(eventId)) throw bad(`eventId must match ${ID_RE}`);
    if (typeof userId !== 'string' || !ID_RE.test(userId)) throw bad(`userId must match ${ID_RE}`);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) throw bad(`quantity must be an integer 1-${MAX_QUANTITY}`);
    if (typeof holdId !== 'string' || !UUID_RE.test(holdId)) throw bad('holdId must be a UUID');
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) throw bad(`ttlSeconds must be an integer 1-${MAX_TTL_SECONDS}`);
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 200) throw bad('idempotencyKey must be 1-200 characters');

    return this.#run('hold', async (tx) => {
      let inserted;
      try {
        inserted = await tx.query(
          `INSERT INTO holds (id, event_id, user_id, expires_at, idempotency_key)
           VALUES ($1, $2, $3, now() + make_interval(secs => $4), $5)
           ON CONFLICT DO NOTHING
           RETURNING expires_at`,
          [holdId, eventId, userId, ttlSeconds, idempotencyKey],
        );
      } catch (err) {
        if (err.code === '23503') throw new InventoryError(404, 'event_not_found', `no event ${eventId}`);
        throw err;
      }

      if (inserted.rowCount === 0) {
        // A committed hold already has this id or idempotency key (an in-flight one would have made us wait).
        const { rows } = await tx.query(VIEW_SQL, [holdId]);
        const existing = rows[0] && toView(rows[0]);
        if (!existing || existing.eventId !== eventId || existing.userId !== userId) {
          throw new InventoryError(409, 'idempotency_key_conflict', 'holdId or idempotencyKey already used for a different hold');
        }
        return { ...existing, replayed: true };
      }

      const { rows } = await tx.query(
        `SELECT id FROM tickets
         WHERE event_id = $1 AND status = 'AVAILABLE'
         ORDER BY id
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [eventId, quantity],
      );
      if (rows.length < quantity) throw new InventoryError(409, 'sold_out', `fewer than ${quantity} tickets available`);

      const ticketIds = rows.map((r) => r.id);
      await tx.query(`UPDATE tickets SET status = 'HELD', hold_id = $1 WHERE id = ANY($2::bigint[])`, [holdId, ticketIds]);
      return {
        holdId,
        eventId,
        userId,
        status: 'HELD',
        ticketIds: ticketIds.map(String),
        expiresAt: inserted.rows[0].expires_at.toISOString(),
      };
    });
  }

  /** The hold and the tickets currently attached to it (HELD or SOLD). */
  async get(holdId) {
    if (typeof holdId !== 'string' || !UUID_RE.test(holdId)) throw bad('holdId must be a UUID');
    const { rows } = await this.track('get_hold', () => this.pool.query(VIEW_SQL, [holdId]));
    if (!rows[0]) throw notFound(holdId);
    return toView(rows[0]);
  }

  /**
   * HELD/PAYMENT_PENDING -> CONFIRMED, tickets HELD -> SOLD, and the `bookings` row (status CONFIRMED, payment_id).
   * Returns the hold view plus `bookingId` and `paymentId`. Confirming twice returns the same booking; a later
   * call can fill in a paymentId the first one lacked, but never replaces one.
   */
  async confirm(holdId, { paymentId } = {}) {
    if (typeof holdId !== 'string' || !UUID_RE.test(holdId)) throw bad('holdId must be a UUID');
    if (paymentId != null && (typeof paymentId !== 'string' || paymentId.length < 1 || paymentId.length > 200)) {
      throw bad('paymentId must be a string of 1-200 characters');
    }
    return this.#run('confirm', async (tx) => {
      const hold = await lockHold(tx, holdId);
      if (hold.status === 'RELEASED' || hold.status === 'EXPIRED') {
        throw new InventoryError(409, 'hold_not_active', `hold is ${hold.status}`);
      }
      // PAYMENT_PENDING is never expired here: once payment started, the saga owns the outcome (events/README.md).
      if (hold.status === 'HELD' && hold.expired) throw new InventoryError(409, 'hold_expired', 'hold expired before confirm');
      if (hold.status !== 'CONFIRMED') {
        await tx.query(`UPDATE tickets SET status = 'SOLD' WHERE hold_id = $1 AND status = 'HELD'`, [holdId]);
        await tx.query(`UPDATE holds SET status = 'CONFIRMED' WHERE id = $1`, [holdId]);
      }
      const { rows: [booking] } = await tx.query(
        `INSERT INTO bookings (id, hold_id, user_id, payment_id, status)
         VALUES (gen_random_uuid(), $1, $2, $3, 'CONFIRMED')
         ON CONFLICT (hold_id) DO UPDATE SET payment_id = COALESCE(bookings.payment_id, EXCLUDED.payment_id)
         RETURNING id, payment_id`,
        [holdId, hold.user_id, paymentId ?? null],
      );
      const { rows } = await tx.query(VIEW_SQL, [holdId]);
      return { ...toView(rows[0]), bookingId: booking.id, paymentId: booking.payment_id };
    });
  }

  /**
   * HELD/PAYMENT_PENDING -> RELEASED (or EXPIRED when reason is EXPIRED), tickets back to AVAILABLE.
   * Returns `{ holdId, eventId, status, reason, ticketIds }` where ticketIds are the tickets this call returned
   * to the pool (the `inventory-released` payload); releasing again returns `ticketIds: []` and `replayed: true`.
   */
  async release(holdId, { reason = 'CANCELLED' } = {}) {
    if (typeof holdId !== 'string' || !UUID_RE.test(holdId)) throw bad('holdId must be a UUID');
    if (!RELEASE_REASONS.includes(reason)) throw bad(`reason must be one of ${RELEASE_REASONS.join(', ')}`);
    return this.#run('release', async (tx) => {
      const hold = await lockHold(tx, holdId);
      if (hold.status === 'CONFIRMED') throw new InventoryError(409, 'hold_confirmed', 'a confirmed hold cannot be released');
      if (hold.status === 'RELEASED' || hold.status === 'EXPIRED') {
        return { holdId, eventId: hold.event_id, status: hold.status, reason, ticketIds: [], replayed: true };
      }
      return releaseLocked(tx, hold, reason);
    });
  }

  /**
   * "Extend +60s" (#141): move a HELD hold's expiresAt back by `extendSeconds`, once. Returns the hold view plus
   * `replayed: true` when it was already extended (nothing changes, so a repeated click or retry is safe).
   * Only the owner may extend; anyone else's hold is answered like a missing one. Never extended: a hold already past
   * expiresAt (an extension never revives a hold), or one that left HELD (once payment starts the saga owns it).
   * The expiry worker locks with SKIP LOCKED, so it either expires the hold before this locks it (409 here) or skips
   * it while this runs and then sees the new expiresAt.
   * @param {string} holdId
   * @param {{ userId: string }} owner
   */
  async extend(holdId, { userId } = {}) {
    if (typeof holdId !== 'string' || !UUID_RE.test(holdId)) throw bad('holdId must be a UUID');
    if (typeof userId !== 'string' || !ID_RE.test(userId)) throw bad(`userId must match ${ID_RE}`);
    const once = () => this.#run('extend', async (tx) => {
      const { rows: [hold] } = await tx.query(
        `SELECT user_id, status, extended_at, expires_at <= now() AS expired FROM holds WHERE id = $1 FOR UPDATE`,
        [holdId],
      );
      if (!hold || hold.user_id !== userId) throw notFound(holdId);
      if (hold.status !== 'HELD') throw new InventoryError(409, 'hold_not_extendable', `hold is ${hold.status}`);
      if (hold.expired) throw new InventoryError(409, 'hold_expired', 'hold expired before the extension');
      const replayed = hold.extended_at !== null;
      if (!replayed) {
        await tx.query(
          `UPDATE holds SET expires_at = expires_at + make_interval(secs => $2), extended_at = now() WHERE id = $1`,
          [holdId, this.extendSeconds],
        );
      }
      const { rows } = await tx.query(VIEW_SQL, [holdId]);
      return { ...toView(rows[0]), replayed };
    });
    try {
      return await once();
    } catch (err) {
      // A database that predates holds.extended_at and missed the start-up migration: add it, then try again.
      if (err.code !== UNDEFINED_COLUMN) throw err;
      await ensureExtensionColumn(this.pool);
      return once();
    }
  }

  /**
   * Expiry worker step (J4): expire up to `limit` HELD holds past `expires_at`, oldest first, in one transaction.
   * PAYMENT_PENDING holds are never picked (the saga owns them). Holds another replica, or a confirm/release/pay,
   * has locked are skipped and picked up by a later run if they are still HELD. Returns the released payloads.
   */
  async expireBatch(limit = 100) {
    return this.#run('expire_batch', async (tx) => {
      const { rows: holds } = await tx.query(
        `SELECT id, event_id, user_id FROM holds
         WHERE status = 'HELD' AND expires_at <= now()
         ORDER BY expires_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      const released = [];
      for (const hold of holds) released.push(await releaseLocked(tx, hold, 'EXPIRED'));
      return released;
    });
  }
}
