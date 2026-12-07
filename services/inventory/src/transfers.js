import { withTransaction, withTicketColumns } from '@flashgate/common';
import { InventoryError } from './store.js';

/**
 * Face-value ticket transfer (#145): the owner of a sold ticket gives it to another signed-in user. One transaction:
 *
 *   1. SELECT the ticket with its hold and event ... FOR UPDATE OF t (two transfers of one ticket run one at a time)
 *   2. check: the caller owns it (owner_id, or the buyer while owner_id is NULL), it is SOLD in a CONFIRMED booking,
 *      not used at the door yet, under the per-ticket limit, and the price is at most the face value
 *   3. UPDATE tickets SET owner_id = <to>, transfers = transfers + 1
 *   4. INSERT the ticket_transfers audit row (who, to whom, face value, price, when)
 *
 * Bumping `transfers` changes every code for the ticket (packages/common/src/tickets.js), so the previous owner's app
 * stops showing a working code the moment the transfer commits.
 *
 * FlashGate does not move money for a transfer: `priceCents` is what the two people agreed (0 = a gift), recorded for
 * the audit and capped at face value here and by a CHECK in the table, so a transfer can never be a markup resale.
 *
 * A retry after a lost response is safe: if the ticket already belongs to `toUserId` and its last transfer came from
 * `fromUserId`, the answer is the same 200 (replayed), not a 404.
 */

const ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/;
const TICKET_ID_RE = /^[1-9]\d{0,17}$/;
export const DEFAULT_TRANSFER_LIMIT = 2;

const bad = (message) => new InventoryError(400, 'bad_request', message);
const notFound = (ticketId) => new InventoryError(404, 'ticket_not_found', `no ticket ${ticketId}`);

export class TicketTransfers {
  /**
   * @param {import('pg').Pool} pool
   * @param {{ limit?: number, track?: (operation: string, fn: () => Promise<any>) => Promise<any> }} [opts]
   *   limit: transfers allowed per ticket (TICKET_TRANSFER_LIMIT, default 2)
   */
  constructor(pool, { limit = DEFAULT_TRANSFER_LIMIT, track = (_op, fn) => fn() } = {}) {
    this.pool = pool;
    this.limit = limit;
    this.track = track;
  }

  /**
   * POST /inventory/tickets/{ticketId}/transfer
   * @param {string} ticketId
   * @param {{ fromUserId?: unknown, toUserId?: unknown, priceCents?: unknown }} req
   * @returns {Promise<{ ticketId: string, holdId: string, eventId: string, seatLabel: string, ownerId: string,
   *   transferId: string, transfers: number, transfersLeft: number, faceValueCents: number, priceCents: number,
   *   transferredAt: string, replayed: boolean }>}
   */
  async transfer(ticketId, { fromUserId, toUserId, priceCents = 0 } = {}) {
    if (typeof fromUserId !== 'string' || !ID_RE.test(fromUserId)) throw bad('fromUserId is required');
    if (typeof toUserId !== 'string' || !ID_RE.test(toUserId)) throw bad('toUserId is required');
    if (fromUserId === toUserId) throw new InventoryError(422, 'same_owner', 'the ticket already belongs to this user');
    if (!Number.isInteger(priceCents) || priceCents < 0) throw bad('priceCents must be a whole number of cents, 0 or more');
    if (typeof ticketId !== 'string' || !TICKET_ID_RE.test(ticketId)) throw notFound(ticketId);

    return this.track('transfer_txn', () => withTicketColumns(this.pool, () => withTransaction(this.pool, async (tx) => {
      const { rows: [t] } = await tx.query(
        `SELECT t.id::text AS ticket_id, t.status, t.hold_id, t.event_id, t.seat_label, t.transfers, t.checked_in_at,
                COALESCE(t.owner_id, h.user_id) AS owner_id, h.status AS hold_status, e.price_cents
         FROM tickets t JOIN holds h ON h.id = t.hold_id JOIN events e ON e.id = t.event_id
         WHERE t.id = $1
         FOR UPDATE OF t`,
        [ticketId],
      );
      if (!t) throw notFound(ticketId);
      const view = (row, replayed) => ({
        ticketId: t.ticket_id,
        holdId: t.hold_id,
        eventId: t.event_id,
        seatLabel: t.seat_label,
        ownerId: row.to_user_id,
        transferId: String(row.id),
        transfers: row.transfers,
        transfersLeft: Math.max(0, this.limit - row.transfers),
        faceValueCents: row.face_value_cents,
        priceCents: row.price_cents,
        transferredAt: row.transferred_at.toISOString(),
        replayed,
      });

      if (t.owner_id !== fromUserId) {
        // A retry of the transfer that already went through answers like the first time.
        if (t.owner_id === toUserId) {
          const { rows: [last] } = await tx.query(
            `SELECT id, from_user_id, to_user_id, face_value_cents, price_cents, transferred_at, $2::int AS transfers
             FROM ticket_transfers WHERE ticket_id = $1 ORDER BY id DESC LIMIT 1`,
            [ticketId, t.transfers],
          );
          if (last?.from_user_id === fromUserId && last.price_cents === priceCents) return view(last, true);
        }
        throw notFound(ticketId); // someone else's ticket looks missing, like someone else's hold
      }
      if (t.status !== 'SOLD' || t.hold_status !== 'CONFIRMED') {
        throw new InventoryError(409, 'ticket_not_transferable', `ticket is ${t.status}, booking is ${t.hold_status}`);
      }
      if (t.checked_in_at) throw new InventoryError(409, 'ticket_already_used', 'this ticket was already scanned at the door');
      if (t.transfers >= this.limit) {
        throw new InventoryError(409, 'transfer_limit_reached', `a ticket can be transferred at most ${this.limit} times`);
      }
      if (priceCents > t.price_cents) {
        throw new InventoryError(422, 'above_face_value', `transfers are at face value or less (${t.price_cents} cents)`);
      }

      await tx.query('UPDATE tickets SET owner_id = $2, transfers = transfers + 1 WHERE id = $1', [ticketId, toUserId]);
      const { rows: [row] } = await tx.query(
        `INSERT INTO ticket_transfers (ticket_id, from_user_id, to_user_id, face_value_cents, price_cents)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, to_user_id, face_value_cents, price_cents, transferred_at, $6::int AS transfers`,
        [ticketId, fromUserId, toUserId, t.price_cents, priceCents, t.transfers + 1],
      );
      return view(row, false);
    }, { retries: 3 })));
  }
}
