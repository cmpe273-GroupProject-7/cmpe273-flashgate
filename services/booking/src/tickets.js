import { createHash, timingSafeEqual } from 'node:crypto';
import {
  TICKET_CODE_PERIOD_SECONDS, ticketWindowAt, rotatingTicketCode, parseTicketCode, ticketCodeMatches, withTicketColumns,
} from '@flashgate/common';
import { BookingError } from './bookings.js';

/**
 * Tickets after the sale (#145): rotating codes, the door check with single entry, and face-value transfer.
 *
 * Codes (packages/common/src/tickets.js): the owner's app shows FG1.<ticketId>.<window>.<mac>, which changes every
 * 15 s, so a screenshot or a forwarded picture goes stale. The mac covers the ticket's hold and transfer count, so a
 * transfer ends every code the previous owner had.
 *
 * Only booking holds TICKET_CODE_SECRET: the app fetches fresh codes (GET /bookings/{holdId}/tickets, GET /tickets)
 * and the door scanner sends what it scanned (POST /bookings/check-in). A code is accepted in its own window and the
 * ones either side, so it works for 15-30 s after it was issued (time to scan, plus a little clock difference between
 * replicas). The first accepted scan sets tickets.checked_in_at; every later scan of the same ticket is
 * `already_used`, so a code shared within its 30 seconds still gets only one person in.
 *
 * Transfers are inventory's (it owns the tickets table): booking passes the signed-in owner on as fromUserId.
 */

export const CODE_PERIOD_SECONDS = TICKET_CODE_PERIOD_SECONDS;
export const windowAt = ticketWindowAt;
export const DEFAULT_TRANSFER_LIMIT = 2; // the same TICKET_TRANSFER_LIMIT default as inventory, which enforces it
const ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TICKET_ID_RE = /^[1-9]\d{0,17}$/;
const MAX_LISTED = 100;

/** Constant-time string comparison (hashing first gives both sides the same length). */
const sameSecret = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

const signedIn = (userId, message) => {
  if (typeof userId !== 'string' || !ID_RE.test(userId)) throw new BookingError(401, 'sign_in_required', message);
};

export class TicketService {
  /**
   * @param {{ pool: import('pg').Pool, secret: string, doorScannerKey?: string, inventoryUrl?: string,
   *           inventoryTimeoutMs?: number, transferLimit?: number, periodSeconds?: number, now?: () => number,
   *           track?: (operation: string, fn: () => Promise<any>) => Promise<any> }} deps
   *   No `doorScannerKey` turns the door check off (503 check_in_disabled).
   */
  constructor({
    pool, secret, doorScannerKey, inventoryUrl, inventoryTimeoutMs = 3000, transferLimit = DEFAULT_TRANSFER_LIMIT,
    periodSeconds = CODE_PERIOD_SECONDS, now = Date.now, track = (_op, fn) => fn(),
  }) {
    if (typeof secret !== 'string' || secret.length === 0) throw new Error('TicketService needs a secret (TICKET_CODE_SECRET)');
    this.pool = pool;
    this.secret = secret;
    this.doorScannerKey = doorScannerKey || null;
    this.inventoryUrl = inventoryUrl;
    this.inventoryTimeoutMs = inventoryTimeoutMs;
    this.transferLimit = transferLimit;
    this.periodSeconds = periodSeconds;
    this.now = now;
    this.track = track;
  }

  #query(operation, sql, params) {
    return this.track(operation, () => withTicketColumns(this.pool, () => this.pool.query(sql, params)));
  }

  /** The current window's end, and a function that gives one ticket row its code and status. */
  #codes() {
    const window = windowAt(this.now(), this.periodSeconds);
    const validUntil = new Date((window + 1) * this.periodSeconds * 1000).toISOString();
    const ticket = (row) => ({
      ticketId: row.ticket_id,
      seatLabel: row.seat_label,
      code: rotatingTicketCode(this.secret, { ticketId: row.ticket_id, holdId: row.hold_id, generation: row.transfers }, window),
      transfersLeft: row.checked_in_at ? 0 : Math.max(0, this.transferLimit - row.transfers),
      checkedInAt: row.checked_in_at ? row.checked_in_at.toISOString() : null,
    });
    return { validUntil, ticket };
  }

  /**
   * GET /bookings/{holdId}/tickets: for the buyer of a CONFIRMED booking, each ticket they still hold with its current
   * code, plus the ones they have transferred (no code). The app asks again at `validUntil`. Someone else's hold looks
   * missing; a person who received a ticket sees it under GET /tickets instead.
   * @param {string} holdId
   * @param {{ userId?: string }} req `userId` is X-User-Id from the gateway (only sent with a session).
   */
  async tickets(holdId, { userId } = {}) {
    signedIn(userId, 'sign in to see your tickets');
    if (typeof holdId !== 'string' || !UUID_RE.test(holdId)) throw new BookingError(404, 'hold_not_found', `no hold ${holdId}`);
    const { rows } = await this.#query('get_tickets',
      `SELECT h.user_id, h.status, h.event_id, h.id AS hold_id, t.id::text AS ticket_id, t.seat_label, t.transfers,
              t.checked_in_at, t.owner_id
       FROM holds h LEFT JOIN tickets t ON t.hold_id = h.id AND t.status = 'SOLD'
       WHERE h.id = $1
       ORDER BY t.id`,
      [holdId],
    );
    if (!rows[0] || rows[0].user_id !== userId) throw new BookingError(404, 'hold_not_found', `no hold ${holdId}`);
    if (rows[0].status !== 'CONFIRMED') throw new BookingError(409, 'booking_not_confirmed', `hold is ${rows[0].status}`);

    const { validUntil, ticket } = this.#codes();
    const sold = rows.filter((r) => r.ticket_id);
    const mine = (r) => r.owner_id === null || r.owner_id === userId;
    return {
      status: 200,
      body: {
        holdId,
        eventId: rows[0].event_id,
        periodSeconds: this.periodSeconds,
        validUntil,
        tickets: sold.filter(mine).map(ticket),
        transferred: sold.filter((r) => !mine(r)).map((r) => ({ ticketId: r.ticket_id, seatLabel: r.seat_label })),
      },
    };
  }

  /**
   * GET /tickets: every sold ticket the signed-in user holds, bought or received, with its current code.
   * @param {{ userId?: string }} req
   */
  async myTickets({ userId } = {}) {
    signedIn(userId, 'sign in to see your tickets');
    const { rows } = await this.#query('my_tickets',
      `SELECT t.id::text AS ticket_id, t.hold_id, t.event_id, t.seat_label, t.transfers, t.checked_in_at, t.owner_id,
              h.user_id AS buyer, e.name AS event_name, e.venue, e.starts_at
       FROM tickets t JOIN holds h ON h.id = t.hold_id JOIN events e ON e.id = t.event_id
       WHERE t.status = 'SOLD' AND h.status = 'CONFIRMED'
         AND (t.owner_id = $1 OR (t.owner_id IS NULL AND h.user_id = $1))
       ORDER BY e.starts_at, t.id
       LIMIT ${MAX_LISTED}`,
      [userId],
    );
    const { validUntil, ticket } = this.#codes();
    return {
      status: 200,
      body: {
        periodSeconds: this.periodSeconds,
        validUntil,
        tickets: rows.map((r) => ({
          ...ticket(r),
          holdId: r.hold_id,
          eventId: r.event_id,
          eventName: r.event_name,
          venue: r.venue,
          startsAt: r.starts_at.toISOString(),
          received: r.buyer !== userId,
        })),
      },
    };
  }

  /**
   * POST /tickets/{ticketId}/transfer: give a ticket to another user at face value or less (#145). The gateway turns
   * the recipient's email into `toUserId`; inventory checks ownership, the limit and the price, and writes the audit row.
   * @param {string} ticketId
   * @param {{ userId?: string, toUserId?: unknown, priceCents?: unknown }} req
   */
  async transfer(ticketId, { userId, toUserId, priceCents } = {}) {
    signedIn(userId, 'sign in to transfer a ticket');
    if (typeof ticketId !== 'string' || !TICKET_ID_RE.test(ticketId)) throw new BookingError(404, 'ticket_not_found', `no ticket ${ticketId}`);
    if (!this.inventoryUrl) throw new BookingError(503, 'inventory_unavailable', 'no inventory configured');
    let res;
    let body;
    try {
      res = await fetch(`${this.inventoryUrl}/inventory/tickets/${ticketId}/transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromUserId: userId, toUserId, priceCents }),
        signal: AbortSignal.timeout(this.inventoryTimeoutMs),
      });
      body = await res.json();
    } catch (err) {
      throw new BookingError(503, 'inventory_unavailable', err.name === 'TimeoutError' ? 'inventory timed out' : 'inventory unreachable');
    }
    if (res.status === 200) return { status: 200, body, outcome: 'transferred' };
    if ([400, 404, 409, 422].includes(res.status)) throw new BookingError(res.status, body.error ?? 'inventory_error', body.message);
    throw new BookingError(503, 'inventory_unavailable', `inventory answered ${res.status}`);
  }

  /**
   * POST /bookings/check-in: the door scanner sends a scanned code with its X-Door-Key. Always 200 for a well-formed
   * request; `valid` says whether to let the person in, and `reason` why not:
   *   malformed (not a FlashGate code), invalid (wrong mac: forged or edited), expired (an old screenshot),
   *   transferred (a code from before the ticket changed hands), not_sold (not, or no longer, part of a confirmed
   *   booking), already_used (this ticket already got someone in; `checkedInAt` says when).
   * The first valid scan marks the ticket used, in one UPDATE ... WHERE checked_in_at IS NULL, so two doors scanning
   * copies of one ticket at the same moment let exactly one person in.
   * @param {{ code?: unknown, doorKey?: string }} req
   */
  async checkIn({ code, doorKey } = {}) {
    if (!this.doorScannerKey) throw new BookingError(503, 'check_in_disabled', 'set DOOR_SCANNER_KEY to turn on the door check');
    if (typeof doorKey !== 'string' || !sameSecret(doorKey, this.doorScannerKey)) {
      throw new BookingError(401, 'invalid_door_key', 'X-Door-Key is missing or wrong');
    }
    if (typeof code !== 'string' || code.length === 0 || code.length > 200) throw new BookingError(400, 'bad_request', 'code is required');

    const rejected = (reason, extra = {}) => ({ status: 200, body: { valid: false, reason, ...extra }, outcome: reason });
    const parsed = parseTicketCode(code);
    if (!parsed) return rejected('malformed');
    const current = windowAt(this.now(), this.periodSeconds);
    if (parsed.window < current - 1 || parsed.window > current + 1) return rejected('expired');

    const { rows: [t] } = await this.#query('check_in',
      `SELECT t.id::text AS ticket_id, t.event_id, t.seat_label, t.hold_id, t.status, t.transfers, t.checked_in_at,
              h.status AS hold_status
       FROM tickets t LEFT JOIN holds h ON h.id = t.hold_id
       WHERE t.id = $1`,
      [parsed.ticketId],
    );
    if (!t) return rejected('invalid');
    if (!t.hold_id) return rejected('not_sold'); // released: the hold its code was made for is gone
    const ticket = { ticketId: t.ticket_id, holdId: t.hold_id, generation: t.transfers };
    if (!ticketCodeMatches(this.secret, parsed, ticket)) {
      for (let g = t.transfers - 1; g >= 0; g -= 1) {
        if (ticketCodeMatches(this.secret, parsed, { ...ticket, generation: g })) return rejected('transferred');
      }
      return rejected('invalid');
    }
    if (t.status !== 'SOLD' || t.hold_status !== 'CONFIRMED') return rejected('not_sold');
    const used = (at) => rejected('already_used', { checkedInAt: at.toISOString() });
    if (t.checked_in_at) return used(t.checked_in_at);

    const { rows: [first] } = await this.#query('check_in_mark',
      `UPDATE tickets SET checked_in_at = now()
       WHERE id = $1 AND checked_in_at IS NULL AND transfers = $2 AND status = 'SOLD'
       RETURNING checked_in_at`,
      [t.ticket_id, t.transfers],
    );
    if (!first) {
      // Another scan (or a transfer) got there between the SELECT and the UPDATE.
      const { rows: [latest] } = await this.#query('check_in', 'SELECT transfers, checked_in_at FROM tickets WHERE id = $1', [t.ticket_id]);
      if (latest?.checked_in_at) return used(latest.checked_in_at);
      return rejected(latest && latest.transfers !== t.transfers ? 'transferred' : 'not_sold');
    }
    return {
      status: 200,
      body: {
        valid: true,
        ticketId: t.ticket_id,
        eventId: t.event_id,
        seatLabel: t.seat_label,
        holdId: t.hold_id,
        checkedInAt: first.checked_in_at.toISOString(),
      },
      outcome: 'valid',
    };
  }
}
