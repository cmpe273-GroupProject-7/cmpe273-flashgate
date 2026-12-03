import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dashboards, readYaml, read, INFRA, ROOT, knownMetrics, metricsIn, panelsOf } from './helpers.js';

const datasource = readYaml(INFRA, 'grafana', 'provisioning', 'datasources', 'prometheus.yml').datasources[0];
const postgres = readYaml(INFRA, 'grafana', 'provisioning', 'datasources', 'postgres.yml').datasources[0];
const all = dashboards();
/** PromQL targets only: SQL panels (Postgres datasource) are checked in grafana-postgres.test.js. */
const promTargets = (p) => p.targets.filter((t) => t.datasource?.uid === datasource.uid);

test('there is a provisioned overview dashboard', () => {
  assert.ok(all.some(({ json }) => json.uid === 'flashgate-overview'));
});

test('metricsIn() finds metric names and ignores labels, functions and variables', () => {
  assert.deepEqual(
    metricsIn('histogram_quantile(0.95, sum by (service, le) (rate(http_request_duration_seconds_bucket{route!~"/metrics"}[$__rate_interval])))'),
    ['http_request_duration_seconds'],
  );
  assert.deepEqual(metricsIn('sum(max by (event) (queue_depth{event=~"$event"})) / up').sort(), ['queue_depth', 'up']);
});

for (const { file, json } of all) {
  const panels = panelsOf(json).filter((p) => p.type !== 'row');

  test(`${file}: every query uses a provisioned datasource, the same one as its panel`, () => {
    const uids = [datasource.uid, postgres.uid];
    for (const p of panels) {
      assert.ok(uids.includes(p.datasource?.uid), `panel "${p.title}" uses datasource ${p.datasource?.uid}`);
      for (const t of p.targets) assert.equal(t.datasource?.uid, p.datasource.uid, `panel "${p.title}" ${t.refId}`);
    }
    for (const v of json.templating.list) assert.equal(v.datasource.uid, datasource.uid);
  });

  test(`${file}: panels have unique ids and refIds, and do not overlap`, () => {
    const ids = panelsOf(json).map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length);
    const cells = new Set();
    for (const p of panelsOf(json)) {
      const refs = (p.targets ?? []).map((t) => t.refId);
      assert.equal(new Set(refs).size, refs.length, `duplicate refId in "${p.title}"`);
      const { x, y, w, h } = p.gridPos;
      assert.ok(x + w <= 24, `"${p.title}" is wider than the grid`);
      for (let i = x; i < x + w; i++) for (let j = y; j < y + h; j++) {
        assert.ok(!cells.has(`${i},${j}`), `"${p.title}" overlaps another panel at ${i},${j}`);
        cells.add(`${i},${j}`);
      }
    }
  });

  test(`${file}: every query only uses metrics a FlashGate service exports`, async () => {
    const known = await knownMetrics();
    const exprs = panels.flatMap((p) => promTargets(p).map((t) => [p.title, t.expr]))
      // label_values(<metric>, <label>): only the first argument is a metric.
      .concat(json.templating.list.map((v) => [`variable ${v.name}`, v.definition.replace(/^label_values\(\s*([^,)]+).*$/, '$1')]));
    for (const [title, expr] of exprs) {
      for (const m of metricsIn(expr)) assert.ok(known.has(m), `"${title}" uses unknown metric ${m}`);
    }
  });
}

test('backpressure panels run exactly the PromQL admission will poll (contracts/metrics.md)', () => {
  const contract = [...read(ROOT, 'contracts', 'metrics.md').matchAll(/^\| DB [^|]+\| `(.+)` \|$/gm)].map((m) => m[1].replaceAll('\\|', '|'));
  assert.equal(contract.length, 3, 'expected the three DB signals in metrics.md');
  const overview = all.find(({ json }) => json.uid === 'flashgate-overview').json;
  const exprs = new Set(panelsOf(overview).flatMap((p) => (p.targets ?? []).map((t) => t.expr)));
  for (const q of contract) assert.ok(exprs.has(q), `dashboard is missing ${q}`);
});

test('the sale dashboard (T8) runs the four backpressure queries admission polls, and covers oversell and saga outcomes', () => {
  const contract = [...read(ROOT, 'contracts', 'metrics.md').matchAll(/^\| (?:DB|Booking) [^|]+\| `(.+)` \|$/gm)].map((m) => m[1].replaceAll('\\|', '|'));
  assert.equal(contract.length, 4, 'expected the four backpressure signals in metrics.md');
  const sale = all.find(({ json }) => json.uid === 'flashgate-sale')?.json;
  assert.ok(sale, 'infra/grafana/dashboards/flashgate-sale.json is provisioned');
  const targets = panelsOf(sale).flatMap((p) => p.targets ?? []);
  const exprs = new Set(targets.map((t) => t.expr));
  for (const q of contract) assert.ok(exprs.has(q), `sale dashboard is missing ${q}`);
  // One chart has queue depth, admit rate and DB p95 together: the backpressure loop in one picture.
  assert.ok(panelsOf(sale).some((p) => {
    const e = (p.targets ?? []).map((t) => t.expr ?? '').join(' ');
    return e.includes('queue_depth') && e.includes('admission_rate') && e.includes('db_query_duration_seconds_bucket');
  }), 'no panel shows queue depth vs admit rate vs DB latency');
  assert.ok(targets.some((t) => /grafana\.oversell/.test(t.rawSql ?? '')), 'no oversell panel');
  assert.ok(targets.some((t) => (t.expr ?? '').includes('saga_outcomes_total')), 'no saga outcomes panel');
});

test('both dashboards link to each other (FlashGate tag)', () => {
  for (const { file, json } of all) {
    assert.ok(json.tags.includes('flashgate'), file);
    assert.ok(json.links?.some((l) => l.type === 'dashboards' && l.tags?.includes('flashgate')), `${file} has no FlashGate dashboards link`);
  }
});

test('the overview charts the booking path: gateway, booking and inventory metrics sit under their own row', () => {
  const overview = all.find(({ json }) => json.uid === 'flashgate-overview').json;
  const panels = panelsOf(overview);
  const row = panels.find((p) => p.type === 'row' && p.title.startsWith('Booking path'));
  assert.ok(row, 'no Booking path row');
  const below = panels.filter((p) => p.type !== 'row' && p.gridPos.y > row.gridPos.y);
  const used = new Set(below.flatMap((p) => (p.targets ?? []).flatMap((t) => metricsIn(t.expr ?? ''))));
  for (const m of ['gateway_admission_checks_total', 'gateway_upstream_errors_total', 'booking_requests_total',
    'inventory_hold_requests_total', 'inventory_holds_expired_total']) {
    assert.ok(used.has(m), `${m} is not charted under the Booking path row`);
  }
  // A total of zero should read 0, not "No data", before the first payment of a sale.
  for (const p of below.filter((x) => x.type === 'stat')) {
    assert.ok(p.targets.every((t) => t.expr.endsWith('or vector(0)')), `stat "${p.title}" shows No data instead of 0`);
  }
});
