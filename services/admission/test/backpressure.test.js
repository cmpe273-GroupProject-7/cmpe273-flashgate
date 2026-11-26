import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { WaitingRoomQueue } from '../../ingress/src/queue.js';
import { PrometheusFeedback, SIGNALS, scoreFor } from '../src/feedback.js';
import { AdmissionController } from '../src/controller.js';
import { buildApp } from '../src/app.js';
import { tryConnect, uniqueEvent, cleanup, REDIS_URL } from './helpers.js';

// T7: admission rate driven by booking/inventory metrics read from Prometheus (contracts/metrics.md).

let redis;
before(async () => { redis = await tryConnect(); });
after(async () => { await redis?.quit(); });

/** Prometheus' /api/v1/query answer for `query`, as [httpStatus, body]. Shared by both fakes below. */
function answer(values, query, byQuery) {
  const name = byQuery.get(query);
  if (!name) return [400, { status: 'error', errorType: 'bad_data', error: `unknown query ${query}` }];
  if (values.down) return [503, {}];
  const v = values[name];
  const result = v === null || v === undefined ? [] : [{ metric: {}, value: [Date.now() / 1000, String(v)] }];
  return [200, { status: 'success', data: { resultType: 'vector', result } }];
}
const queryNames = () => new Map(Object.entries(SIGNALS).map(([name, s]) => [s.query, name]));

/**
 * In-process stand-in for `fetch` against Prometheus, so the scoring tests don't depend on sockets or a
 * busy CI runner's timing. `values.unreachable` makes it fail the way fetch does when nothing listens.
 */
function fakeFetch(values) {
  const byQuery = queryNames();
  const calls = [];
  const fetch = async (url) => {
    const u = new URL(url);
    const query = u.searchParams.get('query');
    calls.push(query);
    if (values.unreachable) throw new TypeError('fetch failed');
    if (u.pathname !== '/api/v1/query') return new Response('not found', { status: 404 });
    const [status, body] = answer(values, query, byQuery);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls, url: 'http://prometheus.test:9090' };
}

/**
 * A stand-in for the Prometheus HTTP API: answers /api/v1/query from `values`, keyed by signal name and
 * looked up by the PromQL text, so a wrong query string shows up as "unknown query" instead of passing.
 * A value of null answers with an empty vector (no series), 'NaN' with a NaN sample.
 */
function fakePrometheus(values) {
  const byQuery = queryNames();
  const calls = [];
  const server = http.createServer((req, res) => {
    const query = new URL(req.url, 'http://x').searchParams.get('query');
    calls.push(query);
    const [status, body] = req.url.startsWith('/api/v1/query')
      ? answer(values, query, byQuery) : [404, { status: 'error', error: 'not found' }];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` });
  }));
}

const healthy = () => ({ dbP95Seconds: 0.02, dbErrorsPerSecond: 0, dbInflight: 2, booking5xxRatio: 0 });

// ---------- pure parts ----------

test('scoreFor is 1 up to ok, 0 from bad, linear in between', () => {
  const t = { ok: 0.1, bad: 0.5 };
  assert.equal(scoreFor(0.05, t), 1);
  assert.equal(scoreFor(0.1, t), 1);
  assert.equal(scoreFor(0.3, t), 0.5);
  assert.equal(scoreFor(0.5, t), 0);
  assert.equal(scoreFor(9, t), 0);
});

test('the PromQL queries are the ones in contracts/metrics.md', () => {
  const doc = readFileSync(new URL('../../../contracts/metrics.md', import.meta.url), 'utf8').replaceAll('\\|', '|');
  for (const [name, s] of Object.entries(SIGNALS)) assert.ok(doc.includes(`\`${s.query}\``), `${name} drifted from the contract`);
  assert.match(doc, /BACKPRESSURE_POLL_SECONDS`, default 5/);
});

test('thresholds can be overridden, and bad must be above ok', () => {
  const f = new PrometheusFeedback({ url: 'http://p', thresholds: { dbInflight: { ok: 50, bad: 100 }, dbP95Seconds: {} } });
  assert.deepEqual([f.signals.dbInflight.ok, f.signals.dbInflight.bad], [50, 100]);
  assert.deepEqual([f.signals.dbP95Seconds.ok, f.signals.dbP95Seconds.bad], [0.1, 0.5]);
  assert.throws(() => new PrometheusFeedback({ url: 'http://p', thresholds: { dbInflight: { ok: 10, bad: 5 } } }), /bad/);
  assert.throws(() => new PrometheusFeedback({}), /url/);
});

// ---------- against an in-process fake of the Prometheus API ----------

test('healthy metrics give factor 1; the worst signal sets the factor', async () => {
  const values = healthy();
  const prom = fakeFetch(values);
  let clock = 0;
  const f = new PrometheusFeedback({ url: prom.url, fetch: prom.fetch, pollMs: 5000, now: () => clock });
  assert.equal(await f.sample(), 1);
  assert.equal(prom.calls.length, 4);

  values.dbP95Seconds = 0.3; // halfway between ok (0.1) and bad (0.5)
  values.dbInflight = 25;    // halfway between 10 and 40 too
  values.booking5xxRatio = 0.082; // the worst: (0.1 - 0.082) / 0.09 = 0.2
  clock += 5000;
  assert.ok(Math.abs((await f.sample()) - 0.2) < 1e-9);
  const d = f.describe();
  assert.equal(d.source, 'prometheus');
  assert.equal(d.readings.booking5xxRatio.score, 0.2);
  assert.equal(d.readings.dbP95Seconds.value, 0.3);
  assert.equal(d.lastError, null);
});

test('polls at most once per pollMs and serves the cached factor in between', async () => {
  const prom = fakeFetch(healthy());
  let clock = 0;
  const f = new PrometheusFeedback({ url: prom.url, fetch: prom.fetch, pollMs: 5000, now: () => clock });
  await f.sample();
  for (let i = 0; i < 20; i++) { clock += 200; await f.sample(); } // 4s of 200 ms ticks
  assert.equal(prom.calls.length, 4);
  clock += 1000;
  await f.sample();
  assert.equal(prom.calls.length, 8);
});

test('drops at once on degradation, recovers by recoveryStep per poll', async () => {
  const values = healthy();
  const prom = fakeFetch(values);
  let clock = 0;
  const f = new PrometheusFeedback({ url: prom.url, fetch: prom.fetch, pollMs: 1000, recoveryStep: 0.25, now: () => clock });
  const next = async () => { clock += 1000; return f.sample(); };
  assert.equal(await f.sample(), 1);
  values.dbErrorsPerSecond = 5; // past bad (2): pool exhausted / deadlocks
  assert.equal(await next(), 0);
  values.dbErrorsPerSecond = 0;
  assert.deepEqual([await next(), await next(), await next(), await next(), await next()], [0.25, 0.5, 0.75, 1, 1]);
});

test('Prometheus down: sample throws (controller keeps its rate) and the factor never rises', async () => {
  const values = healthy();
  const prom = fakeFetch(values);
  let clock = 0;
  const f = new PrometheusFeedback({ url: prom.url, fetch: prom.fetch, pollMs: 1000, now: () => clock });
  values.dbP95Seconds = 0.3;
  assert.equal(await f.sample(), 0.5);
  values.down = true;
  clock += 1000;
  await assert.rejects(f.sample(), /HTTP 503/);
  assert.equal(f.describe().lastError, 'prometheus HTTP 503');
  clock += 200;
  assert.equal(await f.sample(), 0.5); // cached until the next poll, not reset to 1
  values.unreachable = true;
  clock += 1000;
  await assert.rejects(f.sample(), /fetch failed/);
  assert.equal(f.factor, 0.5);
});

test('no data (no series or NaN) keeps each signal at its last score', async () => {
  const values = { dbP95Seconds: null, dbErrorsPerSecond: null, dbInflight: null, booking5xxRatio: 'NaN' };
  const prom = fakeFetch(values);
  let clock = 0;
  const f = new PrometheusFeedback({ url: prom.url, fetch: prom.fetch, pollMs: 1000, now: () => clock });
  assert.equal(await f.sample(), 1); // before the first sale: nothing scraped yet, admit at the base rate
  Object.assign(values, healthy(), { dbP95Seconds: 0.5 });
  clock += 1000;
  assert.equal(await f.sample(), 0);
  values.dbP95Seconds = 'NaN'; // no DB calls in the last 30s: not evidence of recovery
  clock += 1000;
  assert.equal(await f.sample(), 0);
  assert.equal(f.describe().readings.dbP95Seconds.value, 0.5);
});

// ---------- the issue's acceptance test: injected latency lowers admission_rate ----------

test('controller: injected DB latency lowers the rate, recovery raises it again (no Redis)', async () => {
  const values = healthy();
  const prom = fakeFetch(values);
  let clock = 0;
  const admitter = { maxInflight: Infinity, admit: async () => ({ admitted: 0, dropped: 0 }), setRate: async () => {} };
  const feedback = new PrometheusFeedback({ url: prom.url, fetch: prom.fetch, pollMs: 5000, recoveryStep: 0.5, now: () => clock });
  const c = new AdmissionController(admitter, { rate: 20, minRate: 2, events: ['e'], feedback, now: () => clock });
  const tickAfter = async (ms) => { clock += ms; await c.tick(); return c.rate; };
  assert.equal(await tickAfter(200), 20);
  values.dbP95Seconds = 1.2; // booking/inventory slow down
  assert.equal(await tickAfter(200), 20); // next poll not due yet
  assert.equal(await tickAfter(4800), 2); // floor, the line still moves
  values.dbP95Seconds = 0.02;
  assert.equal(await tickAfter(5000), 11); // half way back
  assert.equal(await tickAfter(5000), 20);
});

// One test over real HTTP (a fake Prometheus server), so URL building, encoding and JSON parsing are covered.
test('end to end: injected latency lowers admission_rate and admissions per second', async (t) => {
  if (!redis) return t.skip(`Redis not reachable at ${REDIS_URL}`);
  const eventId = uniqueEvent();
  const values = healthy();
  const prom = await fakePrometheus(values);
  let clock = 0;
  const feedback = new PrometheusFeedback({ url: prom.url, pollMs: 1000, timeoutMs: 10_000, now: () => clock });
  const { app, controller } = buildApp({ redis, secret: 's', rate: 10, minRate: 1, events: [eventId], feedback });
  controller.now = () => clock;
  controller.lastTick = clock;
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const rateMetric = async () => Number((await (await fetch(`${base}/metrics`)).text())
    .match(new RegExp(`admission_rate\\{[^}]*event="${eventId}"[^}]*\\} (\\S+)`))[1]);
  try {
    const q = new WaitingRoomQueue(redis);
    for (let i = 0; i < 40; i++) await q.join(eventId, `user-${i}`);

    clock += 1000;
    assert.equal(await controller.tick(), 10);
    assert.equal(await rateMetric(), 10);

    values.dbP95Seconds = 0.3; // p95 300 ms -> factor 0.5 -> 1 + 9 * 0.5
    clock += 1000;
    assert.equal(await controller.tick(), 5);
    assert.equal(await rateMetric(), 5.5);
    assert.equal(await redis.get(`{evt:${eventId}}:admit_rate`), '5.5'); // ingress ETAs follow too

    values.dbP95Seconds = 2;
    clock += 1000;
    assert.equal(await controller.tick(), 1);
    assert.equal(await rateMetric(), 1);

    const status = await (await fetch(`${base}/admission/status`)).json();
    assert.equal(status.rate, 1);
    assert.equal(status.feedback.source, 'prometheus');
    assert.equal(status.feedback.factor, 0);
    assert.equal(status.feedback.readings.dbP95Seconds.value, 2);
  } finally {
    server.close();
    prom.server.closeAllConnections();
    prom.server.close();
    await cleanup(redis, eventId);
  }
});
