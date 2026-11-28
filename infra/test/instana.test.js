import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appServices, readYaml, read, INFRA, ROOT } from './helpers.js';

const instana = () => readYaml(INFRA, 'instana', 'docker-compose.instana.yml').services;

test('Instana override traces every Node service under its own service name', () => {
  const o = instana();
  for (const { name, service } of appServices()) {
    const env = o[name]?.environment;
    assert.ok(env, `${name} is not traced by the Instana override`);
    assert.equal(env.NODE_OPTIONS, '--import @instana/collector/esm-register.mjs', name);
    assert.equal(env.INSTANA_SERVICE_NAME, service, name);
    assert.deepEqual(o[name].extra_hosts, ['host.docker.internal:host-gateway'], name);
  }
});

test('Instana override names only real services, plus the agent', () => {
  const known = new Set([...appServices().map((s) => s.name), 'instana-agent']);
  for (const name of Object.keys(instana())) assert.ok(known.has(name), `unknown service ${name}`);
});

test('the agent key comes from the environment, never from the file, and the collector is installed', () => {
  const agent = instana()['instana-agent'];
  assert.match(agent.environment.INSTANA_AGENT_KEY, /^\$\{INSTANA_AGENT_KEY:\?/);
  assert.equal(agent.network_mode, 'host');
  const common = JSON.parse(read(ROOT, 'packages', 'common', 'package.json'));
  assert.ok(common.dependencies['@instana/collector'], '@instana/collector must be a dependency of packages/common');
});

test('deploy.sh adds the Instana override only when the host .env has an agent key', () => {
  const sh = read(INFRA, 'aws', 'deploy.sh');
  assert.match(sh, /grep -q '\^INSTANA_AGENT_KEY=\.' "\$ENV_FILE"/);
  assert.match(sh, /infra\/instana\/docker-compose\.instana\.yml/);
});
