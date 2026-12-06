import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createOversellCheck } from '../src/oversell.js';
import { buildApp } from '../src/app.js';
import { tryIsolatedPool, DATABASE_URL } from './helpers.js';

// ---------- the check itself (fake pool, no Postgres) ----------

function fakePool(answers) {
  const pool = { calls: 0, sql: [] };
  pool.query = async (sql) => {
    pool.calls++;
    pool.sql.push(sql);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return { rows: next };
  };
  return pool;
}
const missingView = () => Object.assign(new Error('relation "grafana.oversell" does not exist'), { code: '42P01' });

test('reads oversold seats per event from the dashboard view', async () => {
  const pool = fakePool([[{ event_id: 'evt-a', oversold: 0 }, { event_id: 'evt-b', oversold: 2 }]]);
  const check = createOversellCheck({ pool });
  assert.deepEqual(await check.read(), { ok: true, events: [{ eventId: 'evt-a', oversold: 0 }, { eventId: 'evt-b', oversold: 2 }] });
  assert.match(pool.sql[0], /FROM grafana\.oversell$/);
});

test('runs the query at most once per cacheMs, and two scrapes at once share it', async () => {
  let clock = 0;
  const pool = fakePool([[{ event_id: 'e', oversold: 0 }], [{ event_id: 'e', oversold: 1 }]]);
  const check = createOversellCheck({ pool, cacheMs: 30_000, now: () => clock });
  await Promise.all([check.read(), check.read(), check.read()]);
  assert.equal(pool.calls, 1, 'concurrent scrapes share one query');
  clock += 29_999;
  assert.equal((await check.read()).events[0].oversold, 0, 'cached');
  assert.equal(pool.calls, 1);
  clock += 1;
  assert.equal((await check.read()).events[0].oversold, 1, 'refreshed after cacheMs');
  assert.equal(pool.calls, 2);
});

test('a missing view (grafana-db-init not run yet) is "not checked", never 0, and warns once per window', async () => {
  let clock = 0;
  const logs = [];
  const pool = fakePool([missingView(), missingView(), [{ event_id: 'e', oversold: 0 }]]);
  const check = createOversellCheck({
    pool, cacheMs: 1000, warnEveryMs: 60_000, now: () => clock, log: (level, msg, extra) => logs.push({ level, msg, extra }),
  });
  assert.deepEqual(await check.read(), { ok: false, events: [] });
  clock += 1000;
  assert.deepEqual(await check.read(), { ok: false, events: [] });
  assert.equal(logs.length, 1, 'one warning, not one per scrape');
  assert.equal(logs[0].extra.missingView, true);
  clock += 1000;
  assert.deepEqual(await check.read(), { ok: true, events: [{ eventId: 'e', oversold: 0 }] }, 'recovers once the view exists');
});

test('only a schema-qualified view name is accepted (it is put into SQL)', () => {
  assert.throws(() => createOversellCheck({ pool: fakePool([]), view: 'grafana.oversell; DROP TABLE x' }), /bad oversell view name/);
  assert.throws(() => createOversellCheck({ pool: fakePool([]), view: 'oversell' }), /bad oversell view name/);
});

// ---------- what Prometheus sees (real Postgres, the saga's /metrics) ----------

let pool;
let schema;
before(async () => {
  pool = await tryIsolatedPool();
  if (pool) schema = (await pool.query('SELECT current_schema() AS s')).rows[0].s;
});
after(async () => { await pool?.dispose(); });
const skipIfNoDb = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } return false; };

async function metricsFor(view) {
  const { app } = buildApp({ pool, paymentUrl: 'http://127.0.0.1:9', inventoryUrl: 'http://127.0.0.1:9', oversellView: view, oversellCacheMs: 0 });
  const server = app.listen(0);
  try {
    return await (await fetch(`http://127.0.0.1:${server.address().port}/metrics`)).text();
  } finally { server.close(); }
}

test('/metrics: oversold_seats per event and oversell_check_ok 1 when the view can be read', async (t) => {
  if (skipIfNoDb(t)) return;
  await pool.query(`CREATE VIEW ${schema}.oversell AS SELECT * FROM (VALUES ('evt-a', 0), ('evt-b', 2)) v(event_id, oversold)`);
  const text = await metricsFor(`${schema}.oversell`);
  assert.match(text, /^oversold_seats\{[^}]*event="evt-a"[^}]*\} 0$/m);
  assert.match(text, /^oversold_seats\{[^}]*event="evt-b"[^}]*\} 2$/m);
  assert.match(text, /^oversell_check_ok(\{[^}]*\})? 1$/m);
});

test('/metrics: without the view, oversell_check_ok is 0 and there is no oversold_seats value (unknown, not 0)', async (t) => {
  if (skipIfNoDb(t)) return;
  const text = await metricsFor(`${schema}.no_such_view`);
  assert.match(text, /^oversell_check_ok(\{[^}]*\})? 0$/m);
  assert.doesNotMatch(text, /^oversold_seats\{[^}]*event=/m);
});

test('the real grafana.oversell view, when this database has it, has the columns the check reads', async (t) => {
  if (skipIfNoDb(t)) return;
  const { rows } = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'grafana' AND table_name = 'oversell'",
  );
  if (rows.length === 0) return t.skip('grafana.oversell not created here (grafana-db-init has not run, e.g. in CI)');
  const cols = rows.map((r) => r.column_name);
  for (const c of ['event_id', 'oversold']) assert.ok(cols.includes(c), `grafana.oversell has no ${c}`);
  const check = createOversellCheck({ pool });
  assert.equal((await check.read()).ok, true);
});
