import { withTransaction, backoffMs } from '@flashgate/common';

/**
 * Mock payment processor (S3). Everything lives in the `payments` table, so a crash or restart never loses or
 * repeats a charge:
 *
 *  - createPayment()  stores a PROCESSING row. Idempotent by key: the same key returns the same payment.
 *  - processDue()     the worker: finishes PROCESSING rows whose (simulated) processing time is over, and writes
 *                     payment-succeeded / payment-failed to the outbox in the SAME transaction as the status change.
 *                     A temporary processor_error is retried with backoff + jitter inside the deadline (see below).
 *  - cancelPayment()  the saga's timeout (cancel-first): cancels only if the payment is still PROCESSING.
 *                     Whichever of the worker and the cancel locks the row first wins; the other sees a final status.
 *
 * Rule from contracts/events/README.md: payment never completes a charge after its deadline.
 *
 * Test cards (paymentMethod):
 *   tok_visa            succeeds (unless PAYMENT_FAILURE_RATE makes it fail with processor_error)
 *   tok_chargeDeclined  fails, reason card_declined
 *   tok_slow            never finishes before the deadline, so the saga's cancel wins (PAYMENT_TIMEOUT)
 *   tok_lateSuccess     succeeds just before the deadline (tests "timeout fired, but payment already succeeded")
 *   anything else       fails, reason invalid_payment_method (no default success)
 *
 * Retries: only processor_error is temporary ("time can fix it"); a decline or a bad card is final at once.
 * After a processor_error the payment stays PROCESSING and the next try is due at retry_at = now + backoff (equal
 * jitter, so a burst of errors doesn't retry in lockstep) + processing time. It gives up (FAILED, processor_error)
 * after PAYMENT_MAX_ATTEMPTS tries, or earlier if the next answer would land too close to the deadline (within
 * PAYMENT_RETRY_MARGIN_MS), so a retry never runs into the saga's cancel and nothing is charged after the deadline.
 * Only the final result writes an event: the saga sees nothing new.
 */

export const TOKENS = Object.freeze({
  VISA: 'tok_visa',
  DECLINED: 'tok_chargeDeclined',
  SLOW: 'tok_slow',
  LATE_SUCCESS: 'tok_lateSuccess',
});

export const REASONS = Object.freeze({
  DECLINED: 'card_declined',
  INVALID_METHOD: 'invalid_payment_method',
  PROCESSOR_ERROR: 'processor_error',
  DEADLINE: 'deadline_exceeded',
  CANCELLED: 'cancelled',
});

// Namespace for per-hold advisory locks (pg_advisory_xact_lock(LOCK_NS, hashtext(holdId))).
const LOCK_NS = 273007;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PaymentError extends Error {
  constructor(status, code, message) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}

/** Read and check the env settings. Bad values stop the service at startup instead of misbehaving later. */
export function readConfig(e = process.env) {
  const num = (name, fallback, { min = 0, max = Infinity } = {}) => {
    const raw = e[name];
    const v = raw === undefined || raw === '' ? fallback : Number(raw);
    if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${name} must be a number between ${min} and ${max}, got "${raw}"`);
    return v;
  };
  return {
    latencyMs: num('PAYMENT_LATENCY_MS', 0),
    failureRate: num('PAYMENT_FAILURE_RATE', 0, { max: 1 }),
    timeoutGraceMs: num('PAYMENT_TIMEOUT_GRACE_MS', 30000),
    lateSuccessMarginMs: num('PAYMENT_LATE_SUCCESS_MARGIN_MS', 2000),
    maxAttempts: num('PAYMENT_MAX_ATTEMPTS', 3, { min: 1 }),
    retryBaseMs: num('PAYMENT_RETRY_BASE_MS', 1000),
    retryCapMs: num('PAYMENT_RETRY_CAP_MS', 8000),
    retryMarginMs: num('PAYMENT_RETRY_MARGIN_MS', 1000),
  };
}

/** What the API returns for a payment row. */
export function toView(row) {
  return {
    paymentId: row.payment_id,
    holdId: row.hold_id,
    userId: row.user_id,
    amountCents: row.amount_cents,
    status: row.status,
    failureReason: row.failure_reason ?? null,
    deadline: new Date(row.deadline).toISOString(),
  };
}

function validate(body) {
  const b = body ?? {};
  const problems = [];
  if (typeof b.holdId !== 'string' || !UUID_RE.test(b.holdId)) problems.push('holdId must be a UUID');
  if (typeof b.userId !== 'string' || !b.userId) problems.push('userId is required');
  if (!Number.isInteger(b.amountCents) || b.amountCents <= 0) problems.push('amountCents must be a positive integer');
  if (typeof b.paymentMethod !== 'string' || !b.paymentMethod) problems.push('paymentMethod is required');
  if (typeof b.idempotencyKey !== 'string' || !b.idempotencyKey || b.idempotencyKey.length > 255) problems.push('idempotencyKey is required (max 255 chars)');
  if (typeof b.deadline !== 'string' || Number.isNaN(Date.parse(b.deadline))) problems.push('deadline must be an ISO date-time');
  if (problems.length) throw new PaymentError(400, 'bad_request', problems.join('; '));
  return b;
}

/**
 * Start a charge. Returns { created, payment }: created=true -> new (HTTP 202), false -> replay of the same key (200).
 * Throws PaymentError: 400 bad input, 409 key reused with different details / hold already has another payment,
 * 422 deadline already passed.
 */
export async function createPayment(pool, body) {
  const input = validate(body);
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTransaction(pool, (tx) => createInTx(tx, input));
    } catch (err) {
      // Same key used for two different holds at the same moment: the per-hold locks don't serialize them, the
      // unique index does. Run once more and the lookup finds the winner.
      if (err.code === '23505' && attempt < 2) continue;
      throw err;
    }
  }
}

async function createInTx(tx, input) {
  // Serializes create and cancel for one hold, so a cancel can never miss a payment being created.
  await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_NS, input.holdId]);

  const { rows: [byKey] } = await tx.query('SELECT * FROM payments WHERE idempotency_key = $1', [input.idempotencyKey]);
  if (byKey) {
    const same = byKey.hold_id === input.holdId && byKey.user_id === input.userId
      && byKey.amount_cents === input.amountCents && byKey.payment_method === input.paymentMethod;
    if (!same) throw new PaymentError(409, 'idempotency_key_reused', 'this idempotencyKey was used with different payment details');
    return { created: false, payment: toView(byKey) };
  }

  const { rowCount: holdTaken } = await tx.query('SELECT 1 FROM payments WHERE hold_id = $1', [input.holdId]);
  if (holdTaken) throw new PaymentError(409, 'payment_exists_for_hold', 'this hold already has a payment with a different idempotencyKey');

  // clock_timestamp(), not now(): the time at this statement, after waiting for the lock.
  const { rows: [{ passed }] } = await tx.query('SELECT $1::timestamptz <= clock_timestamp() AS passed', [input.deadline]);
  if (passed) throw new PaymentError(422, 'deadline_passed', 'the payment deadline has already passed; nothing was charged');

  const { rows: [row] } = await tx.query(
    `INSERT INTO payments (hold_id, idempotency_key, payment_id, user_id, amount_cents, payment_method, status, deadline)
     VALUES ($1, $2, 'pay_' || gen_random_uuid(), $3, $4, $5, 'PROCESSING', $6)
     RETURNING *`,
    [input.holdId, input.idempotencyKey, input.userId, input.amountCents, input.paymentMethod, input.deadline],
  );
  return { created: true, payment: toView(row) };
}

export async function getPayment(pool, holdId) {
  if (!UUID_RE.test(holdId)) throw new PaymentError(404, 'payment_not_found');
  const { rows: [row] } = await pool.query('SELECT * FROM payments WHERE hold_id = $1', [holdId]);
  if (!row) throw new PaymentError(404, 'payment_not_found');
  return toView(row);
}

/**
 * Cancel-first timeout. Cancels only a PROCESSING payment; otherwise returns the final status unchanged, so the
 * saga releases on CANCELLED/FAILED and confirms on SUCCEEDED. Safe to call again. Writes no event: the saga
 * releases the hold and inventory-released (reason PAYMENT_TIMEOUT) tells the user.
 * Returns { cancelled, payment }.
 */
export async function cancelPayment(pool, holdId) {
  if (!UUID_RE.test(holdId)) throw new PaymentError(404, 'payment_not_found');
  return withTransaction(pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_NS, holdId]);
    const { rows: [cancelled] } = await tx.query(
      `UPDATE payments SET status = 'CANCELLED', failure_reason = $2, updated_at = now()
       WHERE hold_id = $1 AND status = 'PROCESSING' RETURNING *`,
      [holdId, REASONS.CANCELLED],
    );
    if (cancelled) return { cancelled: true, payment: toView(cancelled) };
    const { rows: [row] } = await tx.query('SELECT * FROM payments WHERE hold_id = $1', [holdId]);
    if (!row) throw new PaymentError(404, 'payment_not_found');
    return { cancelled: false, payment: toView(row) };
  });
}

/** The simulated processor's answer for a payment that is finishing before its deadline. */
export function decide(paymentMethod, { failureRate = 0, random = Math.random } = {}) {
  switch (paymentMethod) {
    case TOKENS.VISA:
      return random() < failureRate ? { status: 'FAILED', reason: REASONS.PROCESSOR_ERROR } : { status: 'SUCCEEDED' };
    case TOKENS.LATE_SUCCESS:
      return { status: 'SUCCEEDED' };
    case TOKENS.DECLINED:
      return { status: 'FAILED', reason: REASONS.DECLINED };
    default: // tok_slow never gets here before its deadline; unknown cards fail
      return { status: 'FAILED', reason: REASONS.INVALID_METHOD };
  }
}

// Rows the worker should finish now:
//  - processing time is over AND the deadline hasn't passed (normal path), or
//  - the deadline passed more than `grace` ago and nobody cancelled (safety net if the saga is down).
// Between the deadline and deadline+grace a row is left alone, so the saga's cancel decides (PAYMENT_TIMEOUT).
// Processing time comes from the card and the env (or retry_at after a processor_error), so it survives restarts.
const DUE = `
  SELECT p.*, clock_timestamp() AS checked_at
  FROM payments p
  CROSS JOIN LATERAL (SELECT CASE p.payment_method
      WHEN '${TOKENS.SLOW}' THEN NULL
      WHEN '${TOKENS.LATE_SUCCESS}' THEN GREATEST(p.created_at, p.deadline - make_interval(secs => $2::float8 / 1000))
      ELSE COALESCE(p.retry_at, p.created_at + make_interval(secs => $1::float8 / 1000))
    END AS ready_at) r
  WHERE p.status = 'PROCESSING'
    AND ((r.ready_at <= clock_timestamp() AND clock_timestamp() <= p.deadline)
         OR p.deadline + make_interval(secs => $3::float8 / 1000) < clock_timestamp())
  ORDER BY p.created_at
  LIMIT $4
  FOR UPDATE OF p SKIP LOCKED`;

/**
 * Finish due payments: status change + outbox row in one transaction (both or neither). Rows are locked with
 * SKIP LOCKED, so two workers (or a worker and a cancel) never finish the same payment twice.
 * Returns the finished payments [{ holdId, status, reason, attempts, ageMs }]; retries scheduled in this pass are
 * reported through onRetry({ holdId, attempt, retryInMs }) and are not in the result.
 */
export async function processDue(pool, {
  latencyMs = 0, lateSuccessMarginMs = 2000, timeoutGraceMs = 30000, failureRate = 0, random, batchSize = 50,
  maxAttempts = 3, retryBaseMs = 1000, retryCapMs = 8000, retryMarginMs = 1000, jitter = Math.random, onRetry = () => {},
} = {}) {
  return withTransaction(pool, async (tx) => {
    const { rows } = await tx.query(DUE, [latencyMs, lateSuccessMarginMs, timeoutGraceMs, batchSize]);
    const done = [];
    for (const row of rows) {
      const checkedAt = new Date(row.checked_at);
      const attempt = row.attempts + 1; // this try
      const outcome = checkedAt > new Date(row.deadline)
        ? { status: 'FAILED', reason: REASONS.DEADLINE }
        : decide(row.payment_method, { failureRate, random });

      if (outcome.reason === REASONS.PROCESSOR_ERROR && attempt < maxAttempts) {
        const retryInMs = backoffMs(attempt, { baseMs: retryBaseMs, capMs: retryCapMs, random: jitter }) + latencyMs;
        const retryAt = new Date(checkedAt.getTime() + retryInMs);
        if (retryAt.getTime() <= new Date(row.deadline).getTime() - retryMarginMs) {
          await tx.query(
            'UPDATE payments SET attempts = $2, retry_at = $3, updated_at = now() WHERE hold_id = $1',
            [row.hold_id, attempt, retryAt],
          );
          onRetry({ holdId: row.hold_id, attempt, retryInMs: Math.round(retryInMs) });
          continue; // still PROCESSING: no event, the saga keeps waiting
        }
        // No time left for another try before the deadline: give up now (below) instead of racing the cancel.
      }

      const tries = outcome.reason === REASONS.DEADLINE ? row.attempts : attempt; // a deadline failure made no try
      await tx.query(
        'UPDATE payments SET status = $2, failure_reason = $3, attempts = $4, updated_at = now() WHERE hold_id = $1',
        [row.hold_id, outcome.status, outcome.reason ?? null, tries],
      );
      const [topic, payload] = outcome.status === 'SUCCEEDED'
        ? ['payment-succeeded', { holdId: row.hold_id, paymentId: row.payment_id, amountCents: row.amount_cents, userId: row.user_id }]
        : ['payment-failed', { holdId: row.hold_id, reason: outcome.reason, userId: row.user_id }];
      // Key = holdId (contracts/events/README.md); the publisher builds the envelope.
      await tx.query(
        'INSERT INTO outbox (event_id, topic, key, payload) VALUES (gen_random_uuid(), $1, $2, $3)',
        [topic, row.hold_id, JSON.stringify(payload)],
      );
      done.push({ holdId: row.hold_id, status: outcome.status, reason: outcome.reason ?? null, attempts: tries, ageMs: checkedAt - new Date(row.created_at) });
    }
    return done;
  });
}

/**
 * Keep a dropped Postgres connection (DB restart, network blip) from crashing the process: a connection that
 * dies while in use emits 'error', which is uncaught without a listener. The work using it fails and rolls back.
 */
export function survivePostgresDrops(pool, onError = () => {}) {
  pool.on('connect', (client) => client.on('error', onError));
  return pool;
}
