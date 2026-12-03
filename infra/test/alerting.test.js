import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { compose, prometheus, readYaml, read, knownMetrics, metricsIn, INFRA, ROOT } from './helpers.js';

const rules = () => readYaml(INFRA, 'prometheus', 'alerts.yml').groups.flatMap((g) => g.rules);

test('every alert has a severity PagerDuty understands and a summary', () => {
  const names = new Set();
  for (const r of rules()) {
    assert.ok(r.alert, 'only alerting rules here');
    assert.ok(!names.has(r.alert), `duplicate alert ${r.alert}`);
    names.add(r.alert);
    assert.ok(['critical', 'warning'].includes(r.labels?.severity), `${r.alert} needs severity critical|warning`);
    assert.ok(r.annotations?.summary, `${r.alert} needs a summary (it is the PagerDuty incident title)`);
  }
});

test('alerts only use metrics that FlashGate exports', async () => {
  const known = await knownMetrics();
  for (const r of rules()) {
    for (const m of metricsIn(r.expr)) assert.ok(known.has(m), `${r.alert} uses unknown metric ${m}`);
  }
});

test('Prometheus loads the rules and sends alerts to Alertmanager', () => {
  const p = prometheus();
  assert.deepEqual(p.rule_files, ['/etc/prometheus/alerts.yml']);
  assert.deepEqual(p.alerting.alertmanagers[0].static_configs[0].targets, ['alertmanager:9093']);
  const { prometheus: prom, alertmanager } = compose().services;
  assert.ok(prom.volumes.includes('./prometheus/alerts.yml:/etc/prometheus/alerts.yml:ro'));
  assert.ok(alertmanager, 'alertmanager is not in compose');
  assert.ok(alertmanager.command.includes('--config.file=/etc/alertmanager/alertmanager.yml'));
});

test('the PagerDuty key never sits in a file in git', () => {
  const pd = readYaml(INFRA, 'alertmanager', 'alertmanager.pagerduty.yml').receivers[0].pagerduty_configs[0];
  assert.equal(pd.routing_key, undefined);
  assert.equal(pd.routing_key_file, '/alertmanager/pagerduty-routing-key');
  const override = readYaml(INFRA, 'pagerduty', 'docker-compose.pagerduty.yml').services.alertmanager;
  assert.match(override.environment.PAGERDUTY_ROUTING_KEY, /^\$\{PAGERDUTY_ROUTING_KEY:\?/);
  assert.match(override.command[0], /> \/alertmanager\/pagerduty-routing-key/);
  assert.match(override.command[0], /--config\.file=\/etc\/alertmanager\/alertmanager\.pagerduty\.yml/);
});

test('deploy.sh adds the PagerDuty override only when the host .env has a routing key', () => {
  const sh = read(INFRA, 'aws', 'deploy.sh');
  assert.match(sh, /grep -q '\^PAGERDUTY_ROUTING_KEY=\.' "\$ENV_FILE"/);
  assert.match(sh, /infra\/pagerduty\/docker-compose\.pagerduty\.yml/);
  const aws = readYaml(INFRA, 'aws', 'docker-compose.aws.yml');
  assert.ok(aws.services.alertmanager, 'alertmanager needs restart + no public port on AWS');
});

test('an out-of-sync ADMISSION_SECRET pages: most reserve token checks failing is critical', () => {
  const rule = rules().find((r) => r.alert === 'AdmissionTokensRejected');
  assert.ok(rule, 'AdmissionTokensRejected is missing');
  assert.equal(rule.labels.severity, 'critical');
  assert.match(rule.expr, /gateway_admission_checks_total\{outcome=~"invalid_token\|token_expired"\}/);
  // A handful of forged tokens with no real traffic must not page anyone.
  assert.match(rule.expr, /and sum\(rate\(gateway_admission_checks_total\[2m\]\)\) > 0\.1/);
  assert.match(rule.annotations.description, /ADMISSION_SECRET/);
});

test('the promtool unit tests (infra/prometheus/alerts.test.yml) only name alerts that exist', () => {
  const unit = readYaml(INFRA, 'prometheus', 'alerts.test.yml');
  assert.deepEqual(unit.rule_files, ['alerts.yml']);
  const names = new Set(rules().map((r) => r.alert));
  const tested = unit.tests.flatMap((t) => t.alert_rule_test.map((a) => a.alertname));
  assert.ok(tested.includes('AdmissionTokensRejected'));
  for (const n of tested) assert.ok(names.has(n), `alerts.test.yml tests unknown alert ${n}`);
});

const RUNBOOKS = 'https://github.com/cmpe273-GroupProject-7/cmpe273-flashgate/blob/main/';
// GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens.
const anchorsIn = (md) => md.split(/\r?\n/).filter((l) => /^#{1,6} /.test(l))
  .map((l) => l.replace(/^#+ /, '').trim().toLowerCase().replace(/[^\w\- ]/g, '').replace(/ /g, '-'));

test('booking path alerts link to a runbook section that exists', () => {
  const bookingPath = ['BookingHighErrorRate', 'GatewayUpstreamErrors', 'AdmissionTokensRejected', 'DatabaseSlow', 'DatabaseErrors'];
  for (const name of bookingPath) {
    assert.ok(rules().find((r) => r.alert === name)?.annotations.runbook_url, `${name} has no runbook_url`);
  }
  for (const r of rules().filter((x) => x.annotations.runbook_url)) {
    const url = r.annotations.runbook_url;
    assert.ok(url.startsWith(RUNBOOKS), `${r.alert}: runbook_url should point into this repo's main branch`);
    const [path, anchor] = url.slice(RUNBOOKS.length).split('#');
    assert.ok(existsSync(join(ROOT, path)), `${r.alert}: ${path} does not exist`);
    assert.ok(anchor, `${r.alert}: link to the alert's own section`);
    assert.ok(anchorsIn(read(ROOT, path)).includes(anchor), `${r.alert}: ${path} has no #${anchor} heading`);
  }
});

test('PagerDuty incidents carry the runbook link', () => {
  const pd = readYaml(INFRA, 'alertmanager', 'alertmanager.pagerduty.yml').receivers[0].pagerduty_configs[0];
  assert.equal(pd.details.runbook, '{{ .CommonAnnotations.runbook_url }}');
});
