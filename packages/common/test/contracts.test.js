import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import client from 'prom-client';
import { createDbMetrics } from '../src/index.js';

const contracts = fileURLToPath(new URL('../../../contracts/', import.meta.url));
const read = (f) => readFileSync(contracts + f, 'utf8');
const schemaFiles = readdirSync(contracts + 'events').filter((f) => f.endsWith('.json'));

test('every event schema parses and follows the envelope', () => {
  assert.ok(schemaFiles.length > 0);
  for (const file of schemaFiles) {
    const schema = JSON.parse(read(`events/${file}`));
    const topic = file.replace(/\.json$/, '');
    assert.equal(schema.title, topic, file);
    assert.equal(schema.properties.type.const, topic, file);
    assert.equal(schema.properties.version.const, 1, file);
    assert.deepEqual(schema.required, ['eventId', 'type', 'version', 'occurredAt', 'aggregateId', 'payload'], file);
    assert.ok(schema.properties.payload.required.includes('holdId'), `${file}: payload needs holdId (aggregateId)`);
    for (const field of schema.properties.payload.required) {
      assert.ok(schema.properties.payload.properties[field], `${file}: required ${field} is not defined`);
    }
  }
});

test('events/README topic table matches the schema files', () => {
  const listed = [...read('events/README.md').matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]).sort();
  const files = schemaFiles.map((f) => f.replace(/\.json$/, '')).sort();
  assert.deepEqual(listed, files);
});

test('createDbMetrics exports exactly the booking/inventory names in metrics.md', async () => {
  const section = read('metrics.md').split('## Exported by booking and inventory')[1].split('\n## ')[0];
  const documented = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]).sort();

  const registry = new client.Registry();
  const db = createDbMetrics(registry);
  const exported = (await registry.getMetricsAsJSON()).map((m) => m.name).sort();
  assert.deepEqual(exported, documented);

  assert.equal(await db.track('hold', async () => 42), 42);
  await assert.rejects(db.track('hold', async () => { throw new Error('boom'); }), /boom/);
  const text = await registry.metrics();
  assert.match(text, /db_query_errors_total\{operation="hold"\} 1/);
  assert.match(text, /db_query_duration_seconds_count\{operation="hold"\} 2/);
  assert.match(text, /db_inflight_queries 0/);
});
