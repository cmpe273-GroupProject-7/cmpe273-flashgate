/**
 * Notification (S4): tell the user how their booking ended. The "email" is mocked: a log line plus a row in
 * notifications_sent. Nothing waits on this service; it only listens.
 *
 * Rules:
 *  - One message per booking OUTCOME, not per event. notifications_sent has PRIMARY KEY (hold_id, kind), so a
 *    redelivered event, or two events about the same outcome (payment-failed, then inventory-released with reason
 *    PAYMENT_FAILED), message the user once.
 *  - The row is written in the SAME transaction as processed_events (the S2 helper's `tx`): either the event is
 *    handled and the message recorded, or neither. A crash in between rolls both back and the retry sends once.
 *  - payment-failed is mapped to a kind the same way the saga picks its release reason (deadline_exceeded or
 *    cancelled -> PAYMENT_TIMEOUT, anything else -> PAYMENT_FAILED), so it lines up with the later
 *    inventory-released and the user isn't told two different stories.
 *  - Events without a userId can't be addressed: logged and counted, not retried (retrying can't add the field).
 *  - payment-succeeded sends nothing: booking-confirmed follows and is the message that matters (with tickets).
 */

export const TOPICS = ['booking-confirmed', 'payment-succeeded', 'payment-failed', 'inventory-released'];

export const KINDS = Object.freeze(['CONFIRMED', 'PAYMENT_FAILED', 'PAYMENT_TIMEOUT', 'EXPIRED', 'CANCELLED']);

/** Same rule as the saga's release reason (services/saga/src/saga.js). */
const paymentFailureKind = (reason) =>
  (reason === 'deadline_exceeded' || reason === 'cancelled' ? 'PAYMENT_TIMEOUT' : 'PAYMENT_FAILED');

/** Which message an event means, or null for none. Pure: no I/O, easy to test. */
export function kindFor(event) {
  const p = event.payload ?? {};
  switch (event.type) {
    case 'booking-confirmed': return 'CONFIRMED';
    case 'payment-failed': return paymentFailureKind(p.reason);
    case 'inventory-released': return KINDS.includes(p.reason) ? p.reason : null;
    default: return null; // payment-succeeded, or anything unexpected
  }
}

const SUBJECTS = {
  CONFIRMED: 'Your tickets are booked',
  PAYMENT_FAILED: 'Your payment did not go through; your seats were released',
  PAYMENT_TIMEOUT: 'Your payment took too long; your seats were released',
  EXPIRED: 'Your hold expired; your seats were released',
  CANCELLED: 'Your hold was cancelled; your seats were released',
};

/** Message text for a kind (the mock email). */
export function render(kind, payload) {
  const tickets = payload.ticketIds?.length ? ` Tickets: ${payload.ticketIds.join(', ')}.` : '';
  const reason = kind === 'PAYMENT_FAILED' && payload.reason && payload.reason !== kind ? ` Reason: ${payload.reason}.` : '';
  return { subject: SUBJECTS[kind], body: `Booking ${payload.holdId}.${tickets}${reason}` };
}

export function createMetrics(registry, client) {
  return {
    sent: new client.Counter({
      name: 'notifications_sent_total', help: 'Messages sent to users, by kind', labelNames: ['kind'], registers: [registry],
    }),
    skipped: new client.Counter({
      name: 'notifications_skipped_total',
      help: 'Events that sent nothing: no_message (e.g. payment-succeeded), already_sent (duplicate outcome), no_user (no userId)',
      labelNames: ['reason'], registers: [registry],
    }),
  };
}

const noopMetrics = { sent: { inc() {} }, skipped: { inc() {} } };

/**
 * Handle one event inside the consumer's transaction. Returns what happened:
 * { result: 'sent' | 'no_message' | 'no_user' | 'already_sent', kind? }.
 */
export async function handleEvent(tx, event, { log = () => {}, metrics = noopMetrics } = {}) {
  const kind = kindFor(event);
  const p = event.payload ?? {};
  const skip = (reason, extra = {}) => {
    metrics.skipped.inc({ reason });
    return { result: reason, ...extra };
  };

  if (!kind) return skip('no_message');
  if (!p.userId) {
    log('warn', 'no userId, cannot notify', { type: event.type, holdId: p.holdId, kind });
    return skip('no_user', { kind });
  }

  // Claim the message. If the row already exists, this outcome was already sent (redelivery or a twin event).
  const { rowCount } = await tx.query(
    'INSERT INTO notifications_sent (hold_id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING', [p.holdId, kind],
  );
  if (rowCount === 0) return skip('already_sent', { kind });

  // The mock "send". Inside the transaction: if the commit fails after this line, the retry may print it again,
  // but notifications_sent holds one row. A real provider would be called after commit with an idempotency key.
  const message = render(kind, p);
  log('info', 'email sent (mock)', { to: p.userId, holdId: p.holdId, kind, ...message });
  metrics.sent.inc({ kind });
  return { result: 'sent', kind };
}
