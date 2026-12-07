import { createApp, log } from '@flashgate/common';
import { runDue, releaseSlots, httpClient, readConfig, createChargeLimiter } from './saga.js';
import { createOversellCheck } from './oversell.js';

const SERVICE = 'saga';

/**
 * HTTP app (healthz + metrics) and the saga worker loop. The Kafka consumer is started in index.js with the
 * shared idempotent-consumer helper (S2) and `handleEvent`. Separate from index.js so tests can inject a pool and
 * fake payment / inventory / admission URLs.
 */
export function buildApp({
  pool, paymentUrl, inventoryUrl, admissionUrl = 'http://admission:3002', config = readConfig({}), pollIntervalMs = 200,
  errorBackoffMs = 1000, batchSize = 20, oversellView = 'grafana.oversell', oversellCacheMs = 30_000,
}) {
  const { app, registry, client } = createApp(SERVICE);

  const outcomes = new client.Counter({
    name: 'saga_outcomes_total',
    help: 'Bookings the saga finished: confirmed, released_payment_failed, released_payment_timeout, released_expired, released_cancelled, anomaly',
    labelNames: ['result'],
    registers: [registry],
  });
  const stepErrors = new client.Counter({
    name: 'saga_step_errors_total',
    help: 'Saga steps that failed and will be retried (charge, cancel, confirm, release, admission_release)',
    labelNames: ['step'],
    registers: [registry],
  });
  const admissionReleases = new client.Counter({
    name: 'saga_admission_releases_total',
    help: 'Admission slots of finished bookings handled by the saga: released, already_free, gave_up, rejected',
    labelNames: ['result'],
    registers: [registry],
  });
  // Read from the table on every scrape, so they are right after a restart.
  new client.Gauge({
    name: 'saga_in_progress',
    help: 'Bookings whose payment the saga is still handling',
    registers: [registry],
    async collect() {
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM saga_state WHERE status IN ('PAYMENT_PENDING','CANCELLING')");
      this.set(rows[0].n);
    },
  });
  new client.Gauge({
    name: 'saga_charges_unsent',
    help: 'Payments requested but not accepted by the payment service yet (grows while payment is down)',
    registers: [registry],
    async collect() {
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM saga_state WHERE status = 'PAYMENT_PENDING' AND payment_deadline IS NULL AND outcome IS NULL");
      this.set(rows[0].n);
    },
  });
  new client.Gauge({
    name: 'saga_oldest_in_progress_seconds',
    help: 'Age of the oldest booking still in progress (0 when none); alert if it keeps growing',
    registers: [registry],
    async collect() {
      const { rows } = await pool.query(
        "SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(updated_at)), 0)::float AS s FROM saga_state WHERE status IN ('PAYMENT_PENDING','CANCELLING')",
      );
      this.set(rows[0].s);
    },
  });

  // Oversell (#118): the sale dashboard's definition, read from Postgres at most every 30 s. While the view cannot be
  // read, oversell_check_ok is 0 and oversold_seats has no values (unknown, not 0).
  const oversell = createOversellCheck({
    pool, view: oversellView, cacheMs: oversellCacheMs, log: (level, msg, extra) => log(SERVICE, level, msg, extra),
  });
  new client.Gauge({
    name: 'oversold_seats',
    help: 'Seats paid for but not sold to the buyer, plus seats sold beyond capacity, per event (grafana.oversell); must be 0',
    labelNames: ['event'],
    registers: [registry],
    async collect() {
      const { events } = await oversell.read();
      this.reset();
      for (const e of events) this.set({ event: e.eventId }, e.oversold);
    },
  });
  new client.Gauge({
    name: 'oversell_check_ok',
    help: '1 if the last oversell check could read grafana.oversell, 0 if not (oversold_seats is then unknown)',
    registers: [registry],
    async collect() {
      this.set((await oversell.read()).ok ? 1 : 0);
    },
  });

  const deps = {
    pool,
    config,
    batchSize,
    payment: httpClient(paymentUrl, { timeoutMs: config.httpTimeoutMs }),
    inventory: httpClient(inventoryUrl, { timeoutMs: config.httpTimeoutMs }),
    admission: httpClient(admissionUrl, { timeoutMs: config.httpTimeoutMs }),
    onAdmissionResult: (result) => admissionReleases.inc({ result }),
    log: (level, msg, extra) => log(SERVICE, level, msg, extra),
    onResult: (result) => outcomes.inc({ result }),
    onStepError: (step) => stepErrors.inc({ step }),
    limiter: createChargeLimiter(config.chargeRatePerSec),
  };

  let running = false;
  let timer;
  let inFlight = Promise.resolve();

  async function tick() {
    let delay = pollIntervalMs;
    try {
      const done = await runDue(deps);
      const freed = await releaseSlots(deps);
      for (const d of [...done, ...freed]) if (d.result !== 'retry') log(SERVICE, 'info', `saga ${d.step}`, d);
      if (done.length === batchSize || freed.length === batchSize) delay = 0;
    } catch (err) {
      log(SERVICE, 'error', 'saga worker pass failed, will retry', { message: err.message });
      delay = errorBackoffMs;
    }
    if (running) timer = setTimeout(() => { inFlight = tick(); }, delay);
  }

  const loop = {
    start() {
      if (running) return;
      running = true;
      inFlight = tick();
    },
    /** Finish the pass in flight, then stop. */
    async stop() {
      running = false;
      clearTimeout(timer);
      await inFlight;
    },
  };

  return { app, loop, registry, deps, outcomes, admissionReleases };
}
