import { withTransaction } from '@flashgate/common';

/**
 * Saga orchestrator (S5): payment-requested -> charge -> confirm or release.
 *
 * Two halves, both driven by the `saga_state` table so nothing lives only in memory:
 *
 *  1. handleEvent(tx, event)  - Kafka handlers (run by startIdempotentConsumer in the same transaction as
 *     processed_events). They ONLY record what happened and when the worker should act (next_attempt_at).
 *  2. runDue(pool, deps)      - the worker. Claims rows whose next_attempt_at has come (with a lease, SKIP LOCKED,
 *     so several saga copies share the work and a dead copy's rows are picked up after the lease) and does the HTTP
 *     step for each: send the charge, cancel at the deadline, or confirm/release in inventory.
 *
 * Rules (contracts/events/README.md + team decisions):
 *  - Seats are released ONLY for payment reasons: card failed (PAYMENT_FAILED) or the payment did not finish by its
 *    deadline (PAYMENT_TIMEOUT). Never because the saga, payment or inventory was down: those are retried forever
 *    with backoff (and show up in metrics) - an outage is ours, not the user's.
 *  - The payment deadline starts when payment ACCEPTS the charge, not when the user clicked Pay.
 *  - Cancel-first at the deadline: CANCELLED/FAILED -> release, SUCCEEDED -> confirm. 404 on cancel means the charge
 *    never reached payment (we crashed in between) -> send it, don't release.
 *  - Every call is idempotent (payment key, inventory confirm/release), so repeating a step after a crash is safe.
 *
 * Row life cycle (status / columns):
 *   HELD (booking-created)
 *   PAYMENT_PENDING, deadline NULL       -> worker sends the charge
 *   PAYMENT_PENDING, deadline set        -> waiting for payment-succeeded/failed; worker wakes at the deadline
 *   CANCELLING                           -> deadline passed, worker asks payment to cancel
 *   outcome CONFIRM / RELEASE            -> worker tells inventory
 *   CONFIRMED (+ booking-confirmed in the outbox) / RELEASED   final
 *   HELD -> RELEASED (inventory-released EXPIRED / CANCELLED)  the user never paid; inventory released the hold
 *
 * Admission slot (#117): booking-created carries the user's waiting-room queue token. Once the row is CONFIRMED or
 * RELEASED, releaseSlots() calls admission's POST /admission/release so the next person in line gets the slot now,
 * not when the slot times out. Same pattern as the worker: claimed with a lease, retried with backoff, state in
 * saga_state (admission_released, admission_next_at, admission_attempts), so a crash or restart never loses it.
 */

export const TOPICS = ['booking-created', 'payment-requested', 'payment-succeeded', 'payment-failed', 'inventory-released'];
const ACTIVE = ['PAYMENT_PENDING', 'CANCELLING'];

export const RESULTS = Object.freeze({
  CONFIRMED: 'confirmed',
  RELEASED_FAILED: 'released_payment_failed',
  RELEASED_TIMEOUT: 'released_payment_timeout',
  RELEASED_EXPIRED: 'released_expired', // never paid: the hold expired (inventory's expiry worker)
  RELEASED_CANCELLED: 'released_cancelled', // never paid: the user cancelled
  ANOMALY: 'anomaly', // e.g. paid but inventory says the hold is gone: needs a human (refund)
});

/** Read and check env settings; a bad value stops the service at startup. */
export function readConfig(e = process.env) {
  const num = (name, fallback, min = 1) => {
    const raw = e[name];
    const v = raw === undefined || raw === '' ? fallback : Number(raw);
    if (!Number.isFinite(v) || v < min) throw new Error(`${name} must be a number >= ${min}, got "${raw}"`);
    return v;
  };
  return {
    paymentTimeoutMs: num('SAGA_PAYMENT_TIMEOUT_MS', 60000),
    // A charge that could not be handed to payment within this long after the booking started is given up
    // (cancel-first, then release as PAYMENT_TIMEOUT): nobody is charged long after they left checkout.
    maxChargeAgeMs: num('SAGA_MAX_CHARGE_AGE_MS', 15 * 60 * 1000),
    // At most this many charges per second per saga copy, so a backlog after an outage does not hit the payment
    // provider all at once. Confirms, releases and cancels are not limited, and go first.
    chargeRatePerSec: num('SAGA_CHARGE_RATE_PER_SEC', 20),
    leaseMs: num('SAGA_LEASE_MS', 30000),
    retryBaseMs: num('SAGA_RETRY_BASE_MS', 500),
    retryCapMs: num('SAGA_RETRY_CAP_MS', 30000),
    httpTimeoutMs: num('SAGA_HTTP_TIMEOUT_MS', 5000),
    // Stop trying to free a booking's admission slot once the booking is this old: the slot (ADMIT_LEASE_SECONDS,
    // at most 10 min, started before the booking) has timed out by itself by then, so there is nothing left to free.
    admissionReleaseMaxAgeMs: num('SAGA_ADMISSION_RELEASE_MAX_AGE_MS', 15 * 60 * 1000),
  };
}

/** Payment idempotency keys are unique across all holds; scope the client's key to the hold so two users can't collide. */
export const paymentKey = (holdId, clientKey) => `${holdId}:${clientKey}`;

/** Exponential backoff with equal jitter, capped (retry 1, 2, ...). */
export function backoffMs(attempt, { retryBaseMs = 500, retryCapMs = 30000, random = Math.random } = {}) {
  const exp = Math.min(retryCapMs, retryBaseMs * 2 ** Math.max(0, attempt - 1));
  return exp / 2 + random() * (exp / 2);
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Event handlers: record only, inside the consumer's transaction.
// ---------------------------------------------------------------------------------------------------------------

/** Release reason for a failed payment: the saga's own deadline vs the card/bank saying no. */
export const releaseReasonFor = (failureReason) =>
  (failureReason === 'deadline_exceeded' || failureReason === 'cancelled' ? 'PAYMENT_TIMEOUT' : 'PAYMENT_FAILED');

/** The queue token from booking-created, if it looks like one (admission accepts 1-256 characters). */
const queueTokenOf = (p) => (typeof p.queueToken === 'string' && p.queueToken.length > 0 && p.queueToken.length <= 256
  ? p.queueToken : null);

export async function handleEvent(tx, event, log = () => {}) {
  const p = event.payload ?? {};
  switch (event.type) {
    case 'booking-created': {
      // The row may exist already (payment-requested or inventory-released came first; topics are not ordered):
      // then fill in only what is missing (seats, queue token). Its status is never changed here. If the booking
      // already finished, saving the token is enough: releaseSlots() picks finished rows with a token.
      await tx.query(
        `INSERT INTO saga_state (hold_id, event_id, user_id, ticket_ids, amount_cents, status, queue_token)
         VALUES ($1, $2, $3, $4, $5, 'HELD', $6)
         ON CONFLICT (hold_id) DO UPDATE SET
           ticket_ids  = CASE WHEN saga_state.ticket_ids = '{}' THEN EXCLUDED.ticket_ids ELSE saga_state.ticket_ids END,
           queue_token = COALESCE(saga_state.queue_token, EXCLUDED.queue_token),
           updated_at  = CASE WHEN saga_state.ticket_ids = '{}' THEN now() ELSE saga_state.updated_at END
         WHERE saga_state.ticket_ids = '{}' OR (saga_state.queue_token IS NULL AND EXCLUDED.queue_token IS NOT NULL)`,
        [p.holdId, p.eventId, p.userId, p.ticketIds ?? [], p.amountCents ?? 0, queueTokenOf(p)],
      );
      return 'recorded';
    }
    case 'payment-requested': {
      // Start only from HELD (or a row we haven't seen yet). A repeat after the payment started, or after the
      // booking finished, changes nothing (D13).
      const { rowCount } = await tx.query(
        `INSERT INTO saga_state (hold_id, event_id, user_id, ticket_ids, amount_cents, status,
                                 idempotency_key, payment_method, next_attempt_at)
         VALUES ($1, $2, $3, '{}', $4, 'PAYMENT_PENDING', $5, $6, now())
         ON CONFLICT (hold_id) DO UPDATE SET
           status = 'PAYMENT_PENDING', amount_cents = EXCLUDED.amount_cents, idempotency_key = EXCLUDED.idempotency_key,
           payment_method = EXCLUDED.payment_method, next_attempt_at = now(), attempts = 0, updated_at = now()
         WHERE saga_state.status = 'HELD'`,
        [p.holdId, p.eventId, p.userId, p.amountCents, p.idempotencyKey, p.paymentMethod],
      );
      if (!rowCount) log('info', 'payment-requested ignored, payment already started or booking finished', { holdId: p.holdId });
      return rowCount ? 'started' : 'ignored';
    }
    case 'payment-succeeded':
    case 'payment-failed': {
      const succeeded = event.type === 'payment-succeeded';
      const { rowCount } = await tx.query(
        `UPDATE saga_state SET outcome = $2, release_reason = $3, payment_id = COALESCE($4, payment_id),
                next_attempt_at = now(), attempts = 0, last_error = NULL, updated_at = now()
         WHERE hold_id = $1 AND status = ANY($5) AND outcome IS NULL`,
        [p.holdId, succeeded ? 'CONFIRM' : 'RELEASE', succeeded ? null : releaseReasonFor(p.reason),
          succeeded ? p.paymentId : null, ACTIVE],
      );
      if (!rowCount) log('info', `${event.type} ignored, already decided or not a payment in progress`, { holdId: p.holdId });
      return rowCount ? 'decided' : 'ignored';
    }
    case 'inventory-released': {
      // Inventory released a hold the user never paid for (EXPIRED, CANCELLED): record it, so saga_state does not
      // say HELD forever. Topics are not ordered against each other, so this can arrive BEFORE booking-created:
      // then create the row as RELEASED, and the late booking-created (ON CONFLICT above) cannot make it HELD again.
      // A release of a hold whose payment the saga is handling is the echo of the saga's own release (or, if the
      // saga hasn't decided, something unexpected): left to the worker, which confirms or releases with inventory.
      if (p.reason !== 'EXPIRED' && p.reason !== 'CANCELLED') return 'ignored';
      const reason = p.reason;
      const { rowCount } = await tx.query(
        `INSERT INTO saga_state (hold_id, event_id, user_id, ticket_ids, amount_cents, status, release_reason)
         VALUES ($1, $2, $3, $4, 0, 'RELEASED', $5)
         ON CONFLICT (hold_id) DO UPDATE SET status = 'RELEASED', release_reason = EXCLUDED.release_reason,
           next_attempt_at = NULL, updated_at = now()
         WHERE saga_state.status = 'HELD'`,
        [p.holdId, p.eventId, p.userId ?? '', p.ticketIds ?? [], reason],
      );
      if (!rowCount) {
        log('warn', `inventory-released ${reason} ignored, payment already started or booking finished`, { holdId: p.holdId });
        return 'ignored';
      }
      return reason === 'CANCELLED' ? RESULTS.RELEASED_CANCELLED : RESULTS.RELEASED_EXPIRED;
    }
    default:
      return 'ignored';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 2. Worker: claim due rows, do one HTTP step each, write the result.
// ---------------------------------------------------------------------------------------------------------------

/** A step error worth retrying (service down, timeout, 5xx). Anything else is a definite answer. */
export class TransientError extends Error {}

/** Small JSON-over-HTTP client. Network errors, timeouts and 5xx become TransientError. */
export function httpClient(baseUrl, { timeoutMs = 5000, fetchImpl = fetch } = {}) {
  return async (method, path, body) => {
    let res;
    try {
      res = await fetchImpl(baseUrl + path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new TransientError(`${method} ${baseUrl}${path}: ${err.cause?.code ?? err.name ?? ''} ${err.message}`.trim());
    }
    const json = await res.json().catch(() => ({}));
    if (res.status >= 500) throw new TransientError(`${method} ${path}: HTTP ${res.status} ${json.error ?? ''}`.trim());
    return { status: res.status, body: json };
  };
}

// Claim up to `limit` due rows in one statement: lock them (SKIP LOCKED, so copies never take the same row) and push
// next_attempt_at out by the lease. If this copy dies mid-step, the row becomes due again when the lease ends.
const CLAIM = `
  UPDATE saga_state s SET next_attempt_at = now() + make_interval(secs => $1::float8 / 1000)
  FROM (SELECT hold_id FROM saga_state
        WHERE status = ANY($3) AND next_attempt_at <= now()
        -- Finish what is decided first (confirm/release: paid users get their tickets), then deadlines (cancel),
        -- then new charges, so a backlog of charges never delays bookings that are already paid.
        ORDER BY (outcome IS NULL), (payment_deadline IS NULL), next_attempt_at
        LIMIT $2 FOR UPDATE SKIP LOCKED) due
  WHERE s.hold_id = due.hold_id
  RETURNING s.*, now() AS db_now`;

/**
 * One worker pass. deps: { pool, payment, inventory, config, log, onResult(result), onStepError(step) }.
 * `payment` / `inventory` are httpClient()s. Returns [{ holdId, step, result }].
 */
/**
 * Token bucket for charges, per saga copy: `ratePerSec` tokens per second, at most `ratePerSec` saved up.
 * take(n) returns how many of n charges may go now.
 */
export function createChargeLimiter(ratePerSec, now = () => Date.now()) {
  let tokens = ratePerSec;
  let last = now();
  return {
    take(n) {
      const t = now();
      tokens = Math.min(ratePerSec, tokens + ((t - last) / 1000) * ratePerSec);
      last = t;
      const allowed = Math.min(n, Math.floor(tokens));
      tokens -= allowed;
      return allowed;
    },
  };
}

/** Which step a claimed row needs next. */
function stepFor(row, config) {
  if (row.outcome) return row.outcome === 'CONFIRM' ? 'confirm' : 'release';
  if (row.payment_deadline !== null) return 'cancel';
  const age = new Date(row.db_now).getTime() - new Date(row.created_at).getTime();
  return age > config.maxChargeAgeMs ? 'giveUp' : 'charge';
}

export async function runDue({ pool, payment, inventory, config = readConfig({}), batchSize = 20, limiter, log = () => {}, onResult = () => {}, onStepError = () => {} }) {
  const { rows } = await pool.query(CLAIM, [config.leaseMs, batchSize, ACTIVE]);
  const done = [];
  const steps = rows.map((row) => ({ row, step: stepFor(row, config) }));
  // Charges over the rate wait for the next pass: put them back as due in a moment (no attempt counted), instead
  // of leaving them leased for leaseMs.
  const charges = steps.filter((x) => x.step === 'charge');
  const allowed = limiter ? limiter.take(charges.length) : charges.length;
  const deferred = new Set(charges.slice(allowed).map((x) => x.row.hold_id));
  if (deferred.size > 0) {
    await pool.query(
      `UPDATE saga_state SET next_attempt_at = now() + interval '200 milliseconds' WHERE hold_id = ANY($1::uuid[])`,
      [[...deferred]],
    );
    for (const id of deferred) done.push({ holdId: id, step: 'charge', result: 'charge_deferred' });
  }
  await Promise.all(steps.filter((x) => !deferred.has(x.row.hold_id)).map(async ({ row, step }) => {
    try {
      const result = await STEPS[step](row, { pool, payment, inventory, config, log });
      if (result && Object.values(RESULTS).includes(result)) onResult(result);
      done.push({ holdId: row.hold_id, step, result });
    } catch (err) {
      const transient = err instanceof TransientError;
      onStepError(step);
      log(transient ? 'warn' : 'error', `saga ${step} failed, will retry`, { holdId: row.hold_id, error: err.message });
      const attempts = row.attempts + 1;
      await pool.query(
        `UPDATE saga_state SET attempts = $2, last_error = $3, updated_at = now(),
                next_attempt_at = now() + make_interval(secs => $4::float8 / 1000)
         WHERE hold_id = $1`,
        [row.hold_id, attempts, `${step}: ${err.message}`.slice(0, 1000), backoffMs(attempts, config)],
      ).catch(() => {}); // if even this fails, the lease makes the row due again
      done.push({ holdId: row.hold_id, step, result: 'retry' });
    }
  }));
  return done;
}

/** Record a decision found through payment (charge replay or cancel answer). Only if nothing decided it meanwhile. */
async function decide(pool, holdId, payment) {
  const confirm = payment.status === 'SUCCEEDED';
  await pool.query(
    `UPDATE saga_state SET outcome = $2, release_reason = $3, payment_id = COALESCE($4, payment_id),
            next_attempt_at = now(), attempts = 0, last_error = NULL, updated_at = now()
     WHERE hold_id = $1 AND status = ANY($5) AND outcome IS NULL`,
    [holdId, confirm ? 'CONFIRM' : 'RELEASE', confirm ? null : releaseReasonFor(payment.failureReason),
      payment.paymentId ?? null, ACTIVE],
  );
}

const STEPS = {
  /**
   * The charge could not be handed to payment within maxChargeAgeMs (payment down for long): stop charging.
   * Cancel-first, like the deadline: the charge may have reached payment with its answer lost, so ask payment.
   * 404 = it never arrived -> release; CANCELLED/FAILED -> release; SUCCEEDED -> confirm (never release a paid
   * booking). If payment still does not answer, keep the seats and ask again later; no new charge is sent.
   */
  async giveUp(row, { pool, payment, log }) {
    const res = await payment('POST', `/payments/${row.hold_id}/cancel`);
    if (res.status === 404) {
      log('warn', 'charge not handed to payment in time, releasing', { holdId: row.hold_id });
      await decide(pool, row.hold_id, { status: 'FAILED', failureReason: 'cancelled' });
      return 'charge_given_up';
    }
    if (res.status !== 200) throw new TransientError(`give-up cancel answered ${res.status}`);
    if (res.body.status === 'PROCESSING') throw new TransientError('payment still processing after cancel');
    await decide(pool, row.hold_id, res.body);
    return 'charge_given_up';
  },

  /** Send the charge. Payment accepting it (202/200) starts the deadline; we save the deadline payment stored. */
  async charge(row, { pool, payment, config }) {
    const deadline = new Date(new Date(row.db_now).getTime() + config.paymentTimeoutMs).toISOString();
    const res = await payment('POST', '/payments', {
      holdId: row.hold_id,
      userId: row.user_id,
      amountCents: row.amount_cents,
      paymentMethod: row.payment_method,
      idempotencyKey: paymentKey(row.hold_id, row.idempotency_key),
      deadline,
    });
    let p = res.body;
    if (res.status === 409) {
      // The hold already has a payment (e.g. created under the same key earlier): follow that one.
      const got = await payment('GET', `/payments/${row.hold_id}`);
      if (got.status !== 200) throw new TransientError(`payment 409 then GET ${got.status}`);
      p = got.body;
    } else if (res.status === 422) {
      throw new TransientError('payment says deadline passed (clock skew?); retrying with a fresh deadline');
    } else if (res.status === 400) {
      // Payment can never accept this request (e.g. bad payment method): a payment failure, not an outage.
      await decide(pool, row.hold_id, { status: 'FAILED', failureReason: `rejected: ${p.message ?? p.error}` });
      return 'charge_rejected';
    } else if (res.status !== 202 && res.status !== 200) {
      throw new TransientError(`payment answered ${res.status}`);
    }
    if (p.status === 'PROCESSING') {
      // Accepted: wake up at payment's deadline (the one it stored, also on a replay).
      await pool.query(
        `UPDATE saga_state SET payment_deadline = $2, payment_id = $3, next_attempt_at = $2, attempts = 0,
                last_error = NULL, updated_at = now()
         WHERE hold_id = $1 AND status = 'PAYMENT_PENDING' AND outcome IS NULL`,
        [row.hold_id, p.deadline, p.paymentId],
      );
      return 'charge_sent';
    }
    // A replay of a payment that already finished (its event is on the way too): decide now.
    await pool.query('UPDATE saga_state SET payment_deadline = COALESCE(payment_deadline, $2) WHERE hold_id = $1', [row.hold_id, p.deadline]);
    await decide(pool, row.hold_id, p);
    return 'charge_already_finished';
  },

  /** Deadline passed with no result: cancel-first. */
  async cancel(row, { pool, payment }) {
    if (row.status === 'PAYMENT_PENDING' && new Date(row.payment_deadline) > new Date(row.db_now)) {
      // Woken early (e.g. a lease ended): never cancel before the deadline, sleep until it.
      await pool.query(
        `UPDATE saga_state SET next_attempt_at = payment_deadline WHERE hold_id = $1 AND status = 'PAYMENT_PENDING' AND outcome IS NULL`,
        [row.hold_id],
      );
      return 'not_yet';
    }
    await pool.query(
      `UPDATE saga_state SET status = 'CANCELLING', updated_at = now() WHERE hold_id = $1 AND status = 'PAYMENT_PENDING' AND outcome IS NULL`,
      [row.hold_id],
    );
    const res = await payment('POST', `/payments/${row.hold_id}/cancel`);
    if (res.status === 404) {
      // Payment never got the charge (we stopped after saving a deadline, before/while calling): send it now.
      await pool.query(
        `UPDATE saga_state SET status = 'PAYMENT_PENDING', payment_deadline = NULL, next_attempt_at = now(), updated_at = now()
         WHERE hold_id = $1 AND outcome IS NULL`,
        [row.hold_id],
      );
      return 'charge_missing_resend';
    }
    if (res.status !== 200) throw new TransientError(`cancel answered ${res.status}`);
    if (res.body.status === 'PROCESSING') throw new TransientError('payment still processing after cancel');
    await decide(pool, row.hold_id, res.body);
    return 'cancel_answered';
  },

  /** Payment succeeded: seats SOLD in inventory, then CONFIRMED + booking-confirmed in one transaction. */
  async confirm(row, { pool, inventory, log }) {
    const res = await inventory('POST', `/inventory/holds/${row.hold_id}/confirm`, { paymentId: row.payment_id ?? undefined });
    if (res.status === 200) {
      const hold = res.body;
      const wrote = await withTransaction(pool, async (tx) => {
        const { rowCount } = await tx.query(
          `UPDATE saga_state SET status = 'CONFIRMED', ticket_ids = $2, next_attempt_at = NULL, last_error = NULL, updated_at = now()
           WHERE hold_id = $1 AND outcome = 'CONFIRM' AND status = ANY($3)`,
          [row.hold_id, hold.ticketIds, ACTIVE],
        );
        if (!rowCount) return false;
        await tx.query(
          'INSERT INTO outbox (event_id, topic, key, payload) VALUES (gen_random_uuid(), $1, $2, $3)',
          ['booking-confirmed', row.hold_id, JSON.stringify({
            holdId: row.hold_id, eventId: hold.eventId ?? row.event_id, userId: hold.userId ?? row.user_id,
            ticketIds: hold.ticketIds, paymentId: row.payment_id,
          })],
        );
        return true;
      });
      return wrote ? RESULTS.CONFIRMED : 'already_confirmed';
    }
    // 404 / 409: inventory says these seats can't be confirmed although the user paid. Never expected (payment in
    // progress holds are never expired); stop and flag it loudly for a human (refund).
    log('error', 'PAID BUT NOT CONFIRMED: inventory refused confirm, needs a refund', { holdId: row.hold_id, status: res.status, error: res.body.error });
    await finish(pool, row.hold_id, 'RELEASED', `paid but inventory refused confirm: ${res.status} ${res.body.error ?? ''}`);
    return RESULTS.ANOMALY;
  },

  /** Payment failed or timed out: give the seats back (inventory writes inventory-released). */
  async release(row, { pool, inventory, log }) {
    const res = await inventory('POST', `/inventory/holds/${row.hold_id}/release`, { reason: row.release_reason });
    if (res.status === 200) {
      const wrote = await finish(pool, row.hold_id, 'RELEASED', null, 'RELEASE');
      if (!wrote) return 'already_released';
      return row.release_reason === 'PAYMENT_TIMEOUT' ? RESULTS.RELEASED_TIMEOUT : RESULTS.RELEASED_FAILED;
    }
    if (res.body.error === 'hold_confirmed') {
      // Our payment failed or timed out, yet inventory says the seats are SOLD. Only the saga confirms holds, and
      // only after a successful payment, so something outside the saga confirmed them (a direct call to inventory's
      // internal API, a hand edit of the database, or a bug). We cannot undo that, so saga_state mirrors inventory
      // (CONFIRMED) and a human reviews it. No booking-confirmed is written: the event requires a paymentId and the
      // user has not paid, so telling them "your tickets are booked" would be wrong.
      log('error', 'CONFIRMED WITHOUT OUR PAYMENT: inventory confirmed these seats outside the saga, needs review',
        { holdId: row.hold_id, releaseReason: row.release_reason });
      await finish(pool, row.hold_id, 'CONFIRMED', `confirmed without our payment (we decided RELEASE: ${row.release_reason}); needs review`);
      return RESULTS.ANOMALY;
    }
    log('error', 'inventory refused release', { holdId: row.hold_id, status: res.status, error: res.body.error });
    await finish(pool, row.hold_id, 'RELEASED', `inventory refused release: ${res.status} ${res.body.error ?? ''}`);
    return RESULTS.ANOMALY;
  },
};

async function finish(pool, holdId, status, error, outcome) {
  const { rowCount } = await pool.query(
    `UPDATE saga_state SET status = $2, last_error = $3, next_attempt_at = NULL, updated_at = now()
     WHERE hold_id = $1 AND status = ANY($4) AND ($5::text IS NULL OR outcome = $5)`,
    [holdId, status, error, ACTIVE, outcome ?? null],
  );
  return rowCount > 0;
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Admission slot: give it back when the booking is finished (#117).
// ---------------------------------------------------------------------------------------------------------------

export const ADMISSION_RESULTS = Object.freeze({
  RELEASED: 'released', // admission freed the slot
  ALREADY_FREE: 'already_free', // the slot had timed out or was released already
  GAVE_UP: 'gave_up', // too old: the slot has timed out by itself (admissionReleaseMaxAgeMs)
  REJECTED: 'rejected', // admission answered 4xx: retrying cannot help
});

// Finished bookings (CONFIRMED / RELEASED) with a queue token whose slot is not released yet. Lease and SKIP LOCKED
// as in CLAIM: several saga copies share the work, and a copy that dies mid-call leaves the row due again.
const CLAIM_SLOTS = `
  UPDATE saga_state s SET admission_next_at = now() + make_interval(secs => $1::float8 / 1000)
  FROM (SELECT hold_id FROM saga_state
        WHERE status IN ('CONFIRMED','RELEASED') AND queue_token IS NOT NULL AND NOT admission_released
          AND admission_next_at <= now()
        ORDER BY admission_next_at
        LIMIT $2 FOR UPDATE SKIP LOCKED) due
  WHERE s.hold_id = due.hold_id
  RETURNING s.hold_id, s.event_id, s.queue_token, s.admission_attempts, s.created_at, now() AS db_now`;

/**
 * One pass: free the admission slot of finished bookings. deps: { pool, admission (httpClient), config, log,
 * onAdmissionResult(result), onStepError(step) }. Returns [{ holdId, step: 'admission_release', result }].
 * Admission down or 5xx -> retried with backoff until the booking is admissionReleaseMaxAgeMs old.
 */
export async function releaseSlots({ pool, admission, config = readConfig({}), batchSize = 20, log = () => {}, onAdmissionResult = () => {}, onStepError = () => {} }) {
  const { rows } = await pool.query(CLAIM_SLOTS, [config.leaseMs, batchSize]);
  return Promise.all(rows.map(async (row) => {
    const step = 'admission_release';
    try {
      let result;
      const age = new Date(row.db_now).getTime() - new Date(row.created_at).getTime();
      if (age > config.admissionReleaseMaxAgeMs) {
        result = ADMISSION_RESULTS.GAVE_UP;
      } else {
        const res = await admission('POST', '/admission/release', { eventId: row.event_id, queueToken: row.queue_token });
        if (res.status === 200) {
          result = res.body.released ? ADMISSION_RESULTS.RELEASED : ADMISSION_RESULTS.ALREADY_FREE;
        } else {
          log('error', 'admission refused to release the slot', { holdId: row.hold_id, status: res.status, error: res.body.error });
          result = ADMISSION_RESULTS.REJECTED;
        }
      }
      await pool.query(
        'UPDATE saga_state SET admission_released = true, admission_next_at = now() WHERE hold_id = $1',
        [row.hold_id],
      );
      onAdmissionResult(result);
      return { holdId: row.hold_id, step, result };
    } catch (err) {
      onStepError(step);
      log(err instanceof TransientError ? 'warn' : 'error', 'freeing the admission slot failed, will retry', { holdId: row.hold_id, error: err.message });
      const attempts = row.admission_attempts + 1;
      await pool.query(
        `UPDATE saga_state SET admission_attempts = $2,
                admission_next_at = now() + make_interval(secs => $3::float8 / 1000)
         WHERE hold_id = $1`,
        [row.hold_id, attempts, backoffMs(attempts, config)],
      ).catch(() => {}); // if even this fails, the lease makes the row due again
      return { holdId: row.hold_id, step, result: 'retry' };
    }
  }));
}

/**
 * The columns releaseSlots() needs (same statements as contracts/db/schema.sql). The AWS database was created
 * before them and deploys do not re-run schema.sql, so the saga adds them at startup if they are missing.
 */
export const ADMISSION_COLUMNS = ['queue_token', 'admission_released', 'admission_next_at', 'admission_attempts'];
export const ADMISSION_COLUMNS_SQL = `
ALTER TABLE saga_state ADD COLUMN IF NOT EXISTS queue_token        TEXT,
                       ADD COLUMN IF NOT EXISTS admission_released BOOLEAN NOT NULL DEFAULT false,
                       ADD COLUMN IF NOT EXISTS admission_next_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
                       ADD COLUMN IF NOT EXISTS admission_attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS saga_state_admission_due_idx ON saga_state (admission_next_at)
  WHERE queue_token IS NOT NULL AND NOT admission_released AND status IN ('CONFIRMED','RELEASED');`;
const ADMISSION_COLUMNS_LOCK = 273006;

/** Add the admission columns if this database lacks them. Returns true if it changed the table. */
export async function ensureAdmissionColumns(pool) {
  const have = async (q) => (await q.query(
    `SELECT count(*)::int AS n FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'saga_state' AND column_name = ANY($1)`,
    [ADMISSION_COLUMNS],
  )).rows[0].n === ADMISSION_COLUMNS.length;
  if (await have(pool)) return false; // the usual case: no ALTER, no lock
  return withTransaction(pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [ADMISSION_COLUMNS_LOCK]); // saga copies starting together
    if (await have(tx)) return false;
    await tx.query(ADMISSION_COLUMNS_SQL);
    return true;
  });
}

/**
 * Keep a dropped Postgres connection from crashing the process (a connection dying mid-use emits 'error').
 * The step using it fails and is retried.
 */
export function survivePostgresDrops(pool, onError = () => {}) {
  pool.on('connect', (client) => client.on('error', onError));
  return pool;
}
