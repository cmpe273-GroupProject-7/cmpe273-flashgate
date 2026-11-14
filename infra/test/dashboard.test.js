import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dashboards, readYaml, read, INFRA, ROOT, knownMetrics, metricsIn, panelsOf } from './helpers.js';

const datasource = readYaml(INFRA, 'grafana', 'provisioning', 'datasources', 'prometheus.yml').datasources[0];
const all = dashboards();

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

  test(`${file}: every query uses the provisioned Prometheus datasource`, () => {
    for (const p of panels) {
      assert.equal(p.datasource?.uid, datasource.uid, `panel "${p.title}"`);
      for (const t of p.targets) assert.equal(t.datasource?.uid, datasource.uid, `panel "${p.title}" ${t.refId}`);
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
    const exprs = panels.flatMap((p) => p.targets.map((t) => [p.title, t.expr]))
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
