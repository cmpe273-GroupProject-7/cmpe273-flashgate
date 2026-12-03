import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compose, prometheus, serviceDirs, appServices, readYaml, read, INFRA, ROOT } from './helpers.js';

const scrapeTargets = () => {
  const byJob = new Map();
  for (const job of prometheus().scrape_configs) {
    byJob.set(job.job_name, job.static_configs.flatMap((s) => s.targets));
  }
  return byJob;
};

test('every service folder runs under `npm run up`', () => {
  const built = new Set(appServices().map((s) => s.service));
  for (const { name } of serviceDirs()) assert.ok(built.has(name), `services/${name} has no compose entry`);
});

test('Prometheus has one job per service, scraping every compose replica on its PORT', () => {
  const jobs = scrapeTargets();
  const ports = new Map(serviceDirs().map((s) => [s.name, s.port]));
  for (const { name, service } of appServices()) {
    const targets = jobs.get(service);
    assert.ok(targets, `no scrape job for ${service}`);
    assert.ok(targets.includes(`${name}:${ports.get(service)}`), `job ${service} does not scrape ${name}:${ports.get(service)}`);
  }
});

test('Prometheus only scrapes hosts that exist in compose', () => {
  const services = new Set(Object.keys(compose().services));
  for (const [job, targets] of scrapeTargets()) {
    if (job === 'prometheus') continue;
    for (const t of targets) assert.ok(services.has(t.split(':')[0]), `${job} scrapes unknown host ${t}`);
  }
});

test('all ingress replicas behind the proxy are scraped separately, named by replica', () => {
  const upstream = [...read(INFRA, 'nginx', 'nginx.conf').matchAll(/server (ingress-\d+:\d+)/g)].map((m) => m[1]);
  assert.equal(upstream.length, 3);
  assert.deepEqual(scrapeTargets().get('ingress').sort(), upstream.sort());

  const relabel = prometheus().scrape_configs.find((j) => j.job_name === 'ingress').relabel_configs[0];
  const instance = 'ingress-2:3001'.replace(new RegExp(`^${relabel.regex}$`), relabel.replacement.replace('$1', '$$1'));
  assert.equal(relabel.target_label, 'instance');
  assert.equal(instance, 'ingress-2');
});

test('compose mounts the Prometheus config and the Grafana provisioning + dashboards', () => {
  const { prometheus: prom, grafana } = compose().services;
  assert.ok(prom.volumes.includes('./prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro'));
  assert.ok(grafana.volumes.includes('./grafana/provisioning:/etc/grafana/provisioning:ro'));

  const provider = readYaml(INFRA, 'grafana', 'provisioning', 'dashboards', 'flashgate.yml').providers[0];
  const mount = grafana.volumes.find((v) => v.startsWith('./grafana/dashboards:'));
  assert.ok(mount, 'dashboards folder is not mounted');
  assert.equal(mount.split(':')[1], provider.options.path);
  assert.ok(grafana.environment.GF_DASHBOARDS_DEFAULT_HOME_DASHBOARD_PATH.startsWith(provider.options.path + '/'));
});

test('admission can reach Prometheus for backpressure (contracts/metrics.md)', () => {
  const { admission } = compose().services;
  assert.equal(admission.environment.PROMETHEUS_URL, 'http://prometheus:9090');
  // The anchor merge must keep the shared env (secret, Redis) alongside the new variable.
  assert.ok(admission.environment.ADMISSION_SECRET);
  assert.ok(admission.environment.REDIS_URL);
  assert.ok(read(ROOT, 'contracts', 'metrics.md').includes('$PROMETHEUS_URL'));
});

test('sign-in (#77): gateway and every ingress replica share SESSION_SECRET and AUTH_REQUIRED, off by default', () => {
  const services = compose().services;
  const checkers = ['gateway', ...Object.keys(services).filter((n) => /^ingress-\d+$/.test(n))];
  assert.ok(checkers.length >= 4, `found ${checkers}`);
  for (const name of checkers) {
    const env = services[name].environment;
    assert.equal(env.SESSION_SECRET, '${SESSION_SECRET:-dev-only-session-secret}', name);
    assert.equal(env.AUTH_REQUIRED, '${AUTH_REQUIRED:-false}', name);
    assert.ok(env.REDIS_URL, `${name} lost the shared env`);
  }
  const gateway = services.gateway.environment;
  assert.equal(gateway.BOOKING_URL, 'http://booking:3004');
  assert.equal(gateway.AUTH_DEV_CODES, '${AUTH_DEV_CODES:-false}', 'codes in responses must be opt-in');
});
