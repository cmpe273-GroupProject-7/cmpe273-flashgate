import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
const EVENT_ID = __ENV.EVENT_ID || 'k6-demo-event';
const VUS = Number(__ENV.VUS || 5);
const RAMP = __ENV.RAMP || '5s';

function durationSeconds(value) {
  const match = String(value).match(/^(\d+(?:\.\d+)?)(ms|s|m)$/);
  if (!match) throw new Error('RAMP must use ms, s, or m (example: 5s)');
  const unit = { ms: 0.001, s: 1, m: 60 };
  return Number(match[1]) * unit[match[2]];
}

const RAMP_SECONDS = durationSeconds(RAMP);
const POLL_SECONDS = Number(__ENV.POLL_SECONDS || 1);
const TIMEOUT_SECONDS = Number(__ENV.TIMEOUT_SECONDS || 30);

export const joinLatency = new Trend('queue_join_latency_ms', true);
export const timeToAdmit = new Trend('queue_time_to_admit_ms', true);
export const admittedUsers = new Counter('queue_admitted_users');
export const failedUsers = new Counter('queue_failed_users');

export const options = {
  scenarios: {
    flash_sale: {
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: 1,
      maxDuration: `${Math.ceil(RAMP_SECONDS + TIMEOUT_SECONDS + 30)}s`,
      exec: 'default',
    },
  },
};

export default function () {
  // Spread one join per VU across the configured ramp-up period.
  if (VUS > 1) {
    sleep(((__VU - 1) / (VUS - 1)) * RAMP_SECONDS);
  }

  const userId = `k6-${__VU}-${__ITER}-${Date.now()}`;
  const started = Date.now();

  const join = http.post(
    `${BASE_URL}/queue/join`,
    JSON.stringify({ eventId: EVENT_ID, userId }),
    { headers: { 'Content-Type': 'application/json' } }
  );

  joinLatency.add(join.timings.duration);

  if (!check(join, { 'join succeeded': (r) => r.status === 200 })) {
    failedUsers.add(1);
    return;
  }

  const token = join.json('queueToken');

  if (!token) {
    failedUsers.add(1);
    return;
  }

  while ((Date.now() - started) / 1000 < TIMEOUT_SECONDS) {
    const status = http.get(
      `${BASE_URL}/queue/status?token=${encodeURIComponent(token)}`
    );

    if (status.status !== 200) {
      failedUsers.add(1);
      return;
    }

    const state = status.json('state');

    if (state === 'ADMITTED') {
      timeToAdmit.add(Date.now() - started);
      admittedUsers.add(1);
      return;
    }

    if (state === 'EXPIRED') {
      failedUsers.add(1);
      return;
    }

    if (state !== 'WAITING') {
      failedUsers.add(1);
      return;
    }

    sleep(POLL_SECONDS);
  }

  failedUsers.add(1);
}
