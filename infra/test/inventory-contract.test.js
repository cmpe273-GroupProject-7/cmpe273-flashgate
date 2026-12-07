import { test } from 'node:test';
import assert from 'node:assert/strict';
import { read, readYaml, ROOT } from './helpers.js';

// contracts/openapi/inventory.yaml against services/inventory/src, read as text so this runs without Postgres.
const spec = () => readYaml(ROOT, 'contracts', 'openapi', 'inventory.yaml');
const appJs = () => read(ROOT, 'services', 'inventory', 'src', 'app.js');
const storeJs = () => read(ROOT, 'services', 'inventory', 'src', 'store.js');
// Handlers call InventoryStore (store.js) or, for face-value transfers (#145), TicketTransfers (transfers.js).
const sources = () => [storeJs(), read(ROOT, 'services', 'inventory', 'src', 'transfers.js')];

/** `post /inventory/holds/{holdId}/confirm` -> the store method its handler calls ('confirm'). */
function routes() {
  const src = appJs();
  const found = [...src.matchAll(/app\.(get|post|put|patch|delete)\('(\/inventory[^']*)'/g)];
  return found.map((m, i) => {
    const handler = src.slice(m.index, found[i + 1]?.index ?? src.length);
    return {
      key: `${m[1]} ${m[2].replace(/:(\w+)/g, '{$1}')}`,
      method: handler.match(/(?:store|transfers)\.(\w+)\(/)?.[1],
    };
  });
}

/** Store method name -> the `status code` pairs it can throw. Each file's notFound() names its own 404 code. */
function errorsByMethod() {
  const out = {};
  for (const src of sources()) {
    const notFoundCode = src.match(/const notFound = .*new InventoryError\(404, '(\w+)'/)?.[1];
    const starts = [...src.matchAll(/^ {2}async (\w+)\(/gm)];
    for (const [i, m] of starts.entries()) {
      const body = src.slice(m.index, starts[i + 1]?.index ?? src.length);
      const errors = new Set();
      if (body.includes('bad(')) errors.add('400 bad_request');
      if (body.includes('notFound(')) errors.add(`404 ${notFoundCode}`);
      if (body.includes('lockHold(')) errors.add('404 hold_not_found');
      for (const e of body.matchAll(/new InventoryError\((\d{3}), '(\w+)'/g)) errors.add(`${e[1]} ${e[2]}`);
      out[m[1]] = errors;
    }
  }
  return out;
}

const operations = () => Object.entries(spec().paths)
  .flatMap(([path, ops]) => Object.entries(ops).map(([method, op]) => ({ key: `${method} ${path}`, op })));

/** The `status code` pairs a documented operation promises: codes are written in brackets in each description. */
const documentedErrors = (op) => new Set(Object.entries(op.responses)
  .filter(([status]) => Number(status) >= 400)
  .flatMap(([status, r]) => [...r.description.matchAll(/\((\w+)\)/g)].map((m) => `${status} ${m[1]}`)));

test('the inventory contract documents exactly the routes inventory serves', () => {
  const served = routes().map((r) => r.key).sort();
  assert.ok(served.length >= 4, `found only ${served.length} routes in app.js`);
  assert.deepEqual(operations().map((o) => o.key).sort(), served);
});

test('every error an inventory route can answer is documented on that route, and no others', () => {
  const thrown = errorsByMethod();
  const ops = Object.fromEntries(operations().map((o) => [o.key, o.op]));
  for (const { key, method } of routes()) {
    assert.ok(thrown[method], `${key}: handler calls ${method}(), which neither store.js nor transfers.js defines`);
    // The handler's catch-all answers 500 internal_error for anything that is not an InventoryError.
    const expected = new Set([...thrown[method], '500 internal_error']);
    assert.deepEqual([...documentedErrors(ops[key])].sort(), [...expected].sort(), key);
  }
});

test('a new hold is 201 and a replayed one 200, both with the hold', () => {
  assert.match(appJs(), /res\.status\(replayed \? 200 : 201\)/);
  const { responses } = spec().paths['/inventory/holds'].post;
  for (const status of ['200', '201']) {
    assert.equal(responses[status].content['application/json'].schema.$ref, '#/components/schemas/Hold', status);
  }
});

test('request limits, release reasons and hold statuses match the code and the schema', () => {
  const src = storeJs();
  const constant = (name) => src.match(new RegExp(`export const ${name} = (.+);`))[1];
  const body = spec().paths['/inventory/holds'].post.requestBody.content['application/json'].schema.properties;
  assert.equal(body.quantity.maximum, Number(constant('MAX_QUANTITY')));
  assert.equal(body.ttlSeconds.maximum, Number(constant('MAX_TTL_SECONDS')));

  const reasons = JSON.parse(constant('RELEASE_REASONS').replaceAll("'", '"'));
  const release = spec().paths['/inventory/holds/{holdId}/release'].post;
  assert.deepEqual(release.requestBody.content['application/json'].schema.properties.reason.enum, reasons);

  const { schemas } = spec().components;
  assert.equal(schemas.Id.pattern, src.match(/const ID_RE = \/(.+)\/;/)[1]);
  const dbStatuses = read(ROOT, 'contracts', 'db', 'schema.sql')
    .match(/CREATE TABLE IF NOT EXISTS holds \([\s\S]*?status IN \(([^)]+)\)/)[1]
    .split(',').map((s) => s.trim().replaceAll("'", ''));
  assert.deepEqual(schemas.HoldStatus.enum, dbStatuses);
});
