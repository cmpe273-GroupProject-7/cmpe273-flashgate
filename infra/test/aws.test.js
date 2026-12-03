import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { compose, read, INFRA } from './helpers.js';

// `!reset` is a docker compose merge tag; the yaml parser only needs to accept it.
const resetTag = { tag: '!reset', collection: 'seq', resolve: () => ({ reset: true }) };
const aws = () => parse(read(INFRA, 'aws', 'docker-compose.aws.yml'), { merge: true, customTags: [resetTag] });

test('AWS override: only Caddy publishes host ports, every other published port is reset', () => {
  const base = compose().services;
  const override = aws().services;
  for (const [name, svc] of Object.entries(base)) {
    if (!svc.ports?.length) continue;
    assert.deepEqual(override[name]?.ports, { reset: true }, `${name} still publishes ${svc.ports} on the host`);
  }
  const published = Object.entries(override).filter(([, s]) => Array.isArray(s.ports) && s.ports.length);
  assert.deepEqual(published.map(([n]) => n), ['caddy']);
  assert.deepEqual(override.caddy.ports, ['80:80', '443:443']);
});

test('AWS override only names services that exist in the base compose file', () => {
  const base = new Set([...Object.keys(compose().services), 'caddy']);
  for (const name of Object.keys(aws().services)) assert.ok(base.has(name), `unknown service ${name}`);
});

test('AWS override: data stores and observability restart with the host; Postgres data persists', () => {
  const s = aws().services;
  for (const name of ['caddy', 'redis', 'kafka', 'postgres', 'prometheus', 'grafana']) {
    assert.equal(s[name].restart, 'unless-stopped', `${name} has no restart policy`);
  }
  assert.ok(s.postgres.volumes.includes('pgdata:/var/lib/postgresql/data'));
  assert.ok(s.postgres.volumes.includes(compose().services.postgres.volumes[0]), 'schema init mount dropped');
});

test('Grafana on AWS is read-only for anonymous users and served at /grafana', () => {
  const env = aws().services.grafana.environment;
  assert.equal(env.GF_AUTH_ANONYMOUS_ORG_ROLE, 'Viewer');
  assert.equal(env.GF_SERVER_SERVE_FROM_SUB_PATH, 'true');
  assert.match(env.GF_SERVER_ROOT_URL, /\/grafana\/$/);
  const caddy = read(INFRA, 'aws', 'Caddyfile');
  assert.match(caddy, /handle \/grafana\*\s*{\s*reverse_proxy grafana:3000/);
  assert.match(caddy, /reverse_proxy proxy:8080/);
  assert.match(caddy, /flush_interval -1/, 'SSE (/queue/stream) needs unbuffered responses');
});

test('CloudFormation opens only 80 and 443 and the deploy role is limited to the configured branch', () => {
  const cfn = read(INFRA, 'aws', 'cloudformation.yaml');
  const ports = [...cfn.matchAll(/FromPort: (\d+)/g)].map((m) => m[1]);
  assert.deepEqual(ports, ['80', '443']);
  // GitHub's sub claim carries the owner and repo ids (repo:<owner>@<id>/<name>@<id>:ref:...), see #94.
  assert.match(cfn, /:sub:\n\s+- !Sub repo:\$\{GitHubRepo\}:ref:refs\/heads\/\$\{GitHubBranch\}\n\s+- !Sub repo:\$\{GitHubRepoWithIds\}:ref:refs\/heads\/\$\{GitHubBranch\}/);
  assert.match(cfn, /Default: cmpe273-GroupProject-7@325491536\/cmpe273-flashgate@1435145709/);
  assert.match(cfn, /Key: Name, Value: flashgate \}\]\n\s+UserData/, 'release.sh finds the host by Name=flashgate');
});

test('sign-in on AWS (#77): the cookie is Secure, and deploy.sh makes a session secret once', () => {
  assert.equal(aws().services.gateway.environment.COOKIE_SECURE, 'true');
  const sh = read(INFRA, 'aws', 'deploy.sh');
  assert.match(sh, /if ! grep -q '\^SESSION_SECRET=\.' "\$ENV_FILE"; then\n\s+echo "SESSION_SECRET=\$\(openssl rand -hex 32\)" >> "\$ENV_FILE"/);
  assert.doesNotMatch(read(INFRA, 'aws', 'docker-compose.aws.yml'), /AUTH_DEV_CODES/, 'never return codes in responses on AWS');
});
