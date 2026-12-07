import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const INGRESS_URL = (__ENV.INGRESS_URL || 'http://localhost:3001').replace(/\/$/, '');
const GATEWAY_URL = (__ENV.GATEWAY_URL || 'http://localhost:3003').replace(/\/$/, '');
const ADMISSION_URL = (__ENV.ADMISSION_URL || '').replace(/\/$/, '');
const EVENT_ID = __ENV.EVENT_ID || 'evt-demo-1';
// Optional, comma-separated section ids (#134), e.g. SECTION_IDS=evt-demo-1:floor,evt-demo-1:upper. Users are spread
// over them round-robin and each reserve is tagged with its section, so k6 reports latency per tier. Unset = any
// section (the reserve body has no sectionId, as before). Needs inventory's sectionId support from #134.
const SECTION_IDS = (__ENV.SECTION_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
const VUS = Number(__ENV.VUS || 1);
const POLL_SECONDS = Number(__ENV.POLL_SECONDS || 1);
const TIMEOUT_SECONDS = Number(__ENV.TIMEOUT_SECONDS || 30);
const CONFIRM_TIMEOUT_SECONDS = Number(__ENV.CONFIRM_TIMEOUT_SECONDS || 10);

export const joined = new Counter('flash_joined');
export const admitted = new Counter('flash_admitted');
export const reserved = new Counter('flash_reserved');
export const paymentStarted = new Counter('flash_payment_started');
export const confirmed = new Counter('flash_confirmed');
export const failed = new Counter('flash_failed');

export const reserveLatency = new Trend('flash_reserve_latency_ms', true);
export const paymentLatency = new Trend('flash_payment_latency_ms', true);

export const options = {
  scenarios: {
    full_sale: {
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: 1,
      maxDuration: `${TIMEOUT_SECONDS + CONFIRM_TIMEOUT_SECONDS + 60}s`,
    },
  },
  thresholds: {
    flash_failed: ['count==0'],
    flash_confirmed: [`count>=${VUS}`],
  },
};

export default function () {
  const userId = `u8-${__VU}-${__ITER}-${Date.now()}`;
  const headers = { 'Content-Type': 'application/json' };

  const join = http.post(
    `${INGRESS_URL}/queue/join`,
    JSON.stringify({ eventId: EVENT_ID, userId }),
    { headers }
  );

  if (!check(join, { 'join succeeded': r => r.status === 200 })) {
    failed.add(1);
    return;
  }

  const queueToken = join.json('queueToken');

  if (!queueToken) {
    failed.add(1);
    return;
  }

  joined.add(1);

  let admissionToken = null;
  const admissionStart = Date.now();

  while ((Date.now() - admissionStart) / 1000 < TIMEOUT_SECONDS) {
    const status = http.get(
      `${INGRESS_URL}/queue/status?token=${encodeURIComponent(queueToken)}`
    );

    if (status.status !== 200) {
      failed.add(1);
      return;
    }

    if (status.json('state') === 'ADMITTED') {
      admissionToken = status.json('admissionToken');
      break;
    }

    if (status.json('state') === 'EXPIRED') {
      failed.add(1);
      return;
    }

    sleep(POLL_SECONDS);
  }

  if (!admissionToken) {
    failed.add(1);
    return;
  }

  admitted.add(1);

  const sectionId = SECTION_IDS.length ? SECTION_IDS[(__VU - 1) % SECTION_IDS.length] : null;
  const reserve = http.post(
    `${GATEWAY_URL}/bookings/reserve`,
    JSON.stringify({ eventId: EVENT_ID, userId, quantity: 1, ...(sectionId ? { sectionId } : {}) }),
    {
      headers: {
        ...headers,
        Authorization: `Bearer ${admissionToken}`,
        'Idempotency-Key': `reserve-${userId}`,
      },
      tags: { section: sectionId || 'any' },
    }
  );

  reserveLatency.add(reserve.timings.duration, { section: sectionId || 'any' });

  if (!check(reserve, { 'reservation succeeded': r => r.status === 201 })) {
    failed.add(1);
    return;
  }

  const holdId = reserve.json('holdId');

  if (!holdId) {
    failed.add(1);
    return;
  }

  reserved.add(1);

  const payment = http.post(
    `${GATEWAY_URL}/bookings/${encodeURIComponent(holdId)}/pay`,
    JSON.stringify({ paymentMethod: 'tok_visa' }),
    {
      headers: {
        ...headers,
        'Idempotency-Key': `payment-${userId}`,
      },
    }
  );

  paymentLatency.add(payment.timings.duration);

  if (!check(payment, { 'payment started': r => r.status === 202 })) {
    failed.add(1);
    return;
  }

  paymentStarted.add(1);

  const confirmStart = Date.now();

  while ((Date.now() - confirmStart) / 1000 < CONFIRM_TIMEOUT_SECONDS) {
    const result = http.get(
      `${GATEWAY_URL}/bookings/${encodeURIComponent(holdId)}`
    );

    if (result.status !== 200) {
      failed.add(1);
      return;
    }

    const state = result.json('status');

    if (state === 'CONFIRMED') {
      confirmed.add(1);

      // Local U8 test helper: free the admission slot after checkout.
      // Production lease release must be handled by backend services.
      if (ADMISSION_URL) {
        const release = http.post(
          `${ADMISSION_URL}/admission/release`,
          JSON.stringify({ eventId: EVENT_ID, queueToken }),
          { headers }
        );
        check(release, { 'admission lease released': r => r.status === 200 && r.json('released') === true });
      }

      return;
    }

    if (state === 'RELEASED' || state === 'EXPIRED') {
      failed.add(1);
      return;
    }

    sleep(POLL_SECONDS);
  }

  // PAYMENT_PENDING is not a completed purchase.
  failed.add(1);
}
