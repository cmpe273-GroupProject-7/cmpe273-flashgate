import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { BookingError } from './bookings.js';

/**
 * Rotating ticket codes (#145). A sold ticket's code is an HMAC of its id and the current 15-second window, like a
 * TOTP, so the QR code on the owner's phone changes every 15 s and a screenshot or a forwarded image goes stale:
 *
 *   FG1.<ticketId>.<window>.<mac>     window = floor(unix seconds / 15)
 *                                     mac    = first 16 base64url chars (96 bits) of
 *                                              HMAC-SHA256(TICKET_CODE_SECRET, "flashgate-ticket:v1:<ticketId>:<window>")
 *
 * Only booking holds the secret: the owner's app fetches fresh codes (GET /bookings/{holdId}/tickets) and the door
 * scanner sends what it scanned (POST /bookings/check-in). The window is in the code so the door can tell a stale
 * code ("expired") from a forged one ("invalid"). A code is accepted in its own window and the next one, so it
 * works for 15-30 s after it was issued (time to scan, plus a little clock difference between booking replicas).
 */

export const CODE_PERIOD_SECONDS = 15;
const MAC_CHARS = 16;
// Ticket ids are BIGSERIAL; 18 digits keeps any match inside bigint, so the lookup never errors on a crafted id.
const CODE_RE = /^FG1\.([1-9]\d{0,17})\.(\d{1,12})\.([A-Za-z0-9_-]{16})$/;
const ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const windowAt = (ms, periodSeconds = CODE_PERIOD_SECONDS) => Math.floor(ms / 1000 / periodSeconds);

/** The code for `ticketId` in `window`. Exported for tests (e.g. to build an old code). */
export function codeFor(secret, ticketId, window) {
  const mac = createHmac('sha256', secret).update(`flashgate-ticket:v1:${ticketId}:${window}`).digest('base64url');
  return `FG1.${ticketId}.${window}.${mac.slice(0, MAC_CHARS)}`;
}

/** Constant-time string comparison (hashing first gives both sides the same length). */
const sameSecret = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export class TicketService {
  /**
   * @param {{ pool: import('pg').Pool, secret: string, doorScannerKey?: string, periodSeconds?: number,
   *           now?: () => number, track?: (operation: string, fn: () => Promise<any>) => Promise<any> }} deps
   *   No `doorScannerKey` turns the door check off (503 check_in_disabled).
   */
  constructor({ pool, secret, doorScannerKey, periodSeconds = CODE_PERIOD_SECONDS, now = Date.now, track = (_op, fn) => fn() }) {
    if (typeof secret !== 'string' || secret.length === 0) throw new Error('TicketService needs a secret (TICKET_CODE_SECRET)');
    this.pool = pool;
    this.secret = secret;
    this.doorScannerKey = doorScannerKey || null;
    this.periodSeconds = periodSeconds;
    this.now = now;
    this.track = track;
  }

  /**
   * GET /bookings/{holdId}/tickets: the signed-in owner's sold tickets for a CONFIRMED booking, each with its current
   * code and the moment it rotates (`validUntil`); the app asks again then. Someone else's hold looks missing.
   * @param {string} holdId
   * @param {{ userId?: string }} req `userId` is X-User-Id from the gateway (only sent with a session).
   */
  async tickets(holdId, { userId } = {}) {
    if (typeof userId !== 'string' || !ID_RE.test(userId)) throw new BookingError(401, 'sign_in_required', 'sign in to see your tickets');
    if (typeof holdId !== 'string' || !UUID_RE.test(holdId)) throw new BookingError(404, 'hold_not_found', `no hold ${holdId}`);
    const { rows } = await this.track('get_tickets', () => this.pool.query(
      `SELECT h.user_id, h.status, h.event_id, t.id::text AS ticket_id, t.seat_label
       FROM holds h LEFT JOIN tickets t ON t.hold_id = h.id AND t.status = 'SOLD'
       WHERE h.id = $1
       ORDER BY t.id`,
      [holdId],
    ));
    if (!rows[0] || rows[0].user_id !== userId) throw new BookingError(404, 'hold_not_found', `no hold ${holdId}`);
    if (rows[0].status !== 'CONFIRMED') throw new BookingError(409, 'booking_not_confirmed', `hold is ${rows[0].status}`);

    const window = windowAt(this.now(), this.periodSeconds);
    const validUntil = new Date((window + 1) * this.periodSeconds * 1000).toISOString();
    const tickets = rows.filter((r) => r.ticket_id).map((r) => ({
      ticketId: r.ticket_id,
      seatLabel: r.seat_label,
      code: codeFor(this.secret, r.ticket_id, window),
    }));
    return { status: 200, body: { holdId, eventId: rows[0].event_id, periodSeconds: this.periodSeconds, validUntil, tickets } };
  }

  /**
   * POST /bookings/check-in: the door scanner sends a scanned code with its X-Door-Key. Always 200 for a well-formed
   * request; `valid` says whether to let the person in, and `reason` why not:
   *   malformed (not a FlashGate code), invalid (wrong MAC: forged or edited), expired (an old screenshot),
   *   not_sold (the ticket is not, or no longer, part of a confirmed booking).
   * Stateless: it does not mark the ticket as used (single entry is follow-up work).
   * @param {{ code?: unknown, doorKey?: string }} req
   */
  async checkIn({ code, doorKey } = {}) {
    if (!this.doorScannerKey) throw new BookingError(503, 'check_in_disabled', 'set DOOR_SCANNER_KEY to turn on the door check');
    if (typeof doorKey !== 'string' || !sameSecret(doorKey, this.doorScannerKey)) {
      throw new BookingError(401, 'invalid_door_key', 'X-Door-Key is missing or wrong');
    }
    if (typeof code !== 'string' || code.length === 0 || code.length > 200) throw new BookingError(400, 'bad_request', 'code is required');

    const rejected = (reason) => ({ status: 200, body: { valid: false, reason }, outcome: reason });
    const m = CODE_RE.exec(code);
    if (!m) return rejected('malformed');
    const [, ticketId, windowText, mac] = m;
    const window = Number(windowText);
    const expected = codeFor(this.secret, ticketId, window).slice(-MAC_CHARS);
    if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return rejected('invalid');
    const current = windowAt(this.now(), this.periodSeconds);
    if (window < current - 1 || window > current + 1) return rejected('expired');

    const { rows: [ticket] } = await this.track('check_in', () => this.pool.query(
      `SELECT t.id::text AS ticket_id, t.event_id, t.seat_label, t.hold_id
       FROM tickets t JOIN holds h ON h.id = t.hold_id
       WHERE t.id = $1 AND t.status = 'SOLD' AND h.status = 'CONFIRMED'`,
      [ticketId],
    ));
    if (!ticket) return rejected('not_sold');
    return {
      status: 200,
      body: { valid: true, ticketId: ticket.ticket_id, eventId: ticket.event_id, seatLabel: ticket.seat_label, holdId: ticket.hold_id },
      outcome: 'valid',
    };
  }
}
