import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { createApp, createDbMetrics } from '@flashgate/common';

export const INFRA = join(dirname(fileURLToPath(import.meta.url)), '..');
export const ROOT = join(INFRA, '..');

export const read = (...parts) => readFileSync(join(...parts), 'utf8');
/** `merge: true` so the compose `<<: *service` anchors resolve like docker compose resolves them. */
export const readYaml = (...parts) => parse(read(...parts), { merge: true });

export const compose = () => readYaml(INFRA, 'docker-compose.yml');
export const prometheus = () => readYaml(INFRA, 'prometheus', 'prometheus.yml');
export const dashboards = () => readdirSync(join(INFRA, 'grafana', 'dashboards'))
  .filter((f) => f.endsWith('.json'))
  .map((file) => ({ file, json: JSON.parse(read(INFRA, 'grafana', 'dashboards', file)) }));

/** services/<name>/ folders, each with the default PORT its index.js listens on. */
export function serviceDirs() {
  return readdirSync(join(ROOT, 'services'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map(({ name }) => {
      const src = read(ROOT, 'services', name, 'src', 'index.js');
      const m = src.match(/env\('PORT',\s*'(\d+)'\)/);
      return { name, port: m ? Number(m[1]) : null };
    });
}

/** Compose services built from infra/Dockerfile.service: compose name -> SERVICE build arg. */
export function appServices(c = compose()) {
  return Object.entries(c.services)
    .filter(([, s]) => s.build?.args?.SERVICE)
    .map(([name, s]) => ({ name, service: s.build.args.SERVICE, def: s }));
}

/**
 * Every metric name a FlashGate service can export: what createApp() + createDbMetrics() register
 * (HTTP histogram, Node process metrics, contracts/metrics.md DB metrics) plus every `name: '...'`
 * registered in services/<name>/src.
 */
export async function knownMetrics() {
  const names = new Set(['up', 'ALERTS', 'scrape_duration_seconds', 'scrape_samples_scraped']);
  const { registry } = createApp('infra-test');
  createDbMetrics(registry);
  for (const m of await registry.getMetricsAsJSON()) names.add(m.name);
  // Each service's own metrics, plus the shared ones defined in packages/common (e.g. the Kafka consumer's
  // dlq_messages_total and consumer_failing_messages, which every consumer service exports).
  const dirs = [...serviceDirs().map(({ name }) => join(ROOT, 'services', name, 'src')), join(ROOT, 'packages', 'common', 'src')];
  for (const dir of dirs) {
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.js'))) {
      for (const [, metric] of read(dir, f).matchAll(/name:\s*'([a-z_:][a-z0-9_:]*)'/g)) names.add(metric);
    }
  }
  return names;
}

const PROMQL_WORDS = new Set(['by', 'without', 'on', 'ignoring', 'group_left', 'group_right', 'bool', 'and', 'or', 'unless', 'offset', 'inf', 'nan']);

/** Metric names referenced by a PromQL expression (histogram _bucket/_count/_sum folded to the base name). */
export function metricsIn(expr) {
  const stripped = expr
    .replace(/"(?:[^"\\]|\\.)*"/g, '""') //   label values
    .replace(/\{[^}]*\}/g, '') //             label matchers
    .replace(/\[[^\]]*\]/g, '') //            range selectors
    .replace(/\b(by|without|on|ignoring)\s*\([^)]*\)/g, ''); // grouping labels
  const out = new Set();
  for (const [, id] of stripped.matchAll(/\b([a-zA-Z_:][a-zA-Z0-9_:]*)\b(?!\s*\()/g)) {
    if (PROMQL_WORDS.has(id.toLowerCase()) || id.startsWith('$')) continue;
    out.add(id.replace(/_(bucket|count|sum)$/, ''));
  }
  return [...out];
}

/** Flatten a dashboard's panels (rows may nest panels when collapsed). */
export function panelsOf(dashboard) {
  return dashboard.panels.flatMap((p) => [p, ...(p.panels ?? [])]);
}
