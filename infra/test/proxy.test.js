import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { compose, serviceDirs, read, INFRA, ROOT } from './helpers.js';

// Issue #37: the proxy on :8080 is the single entry point for the UI and every API it calls.

const conf = () => read(INFRA, 'nginx', 'nginx.conf');
const dockerfile = () => read(INFRA, 'nginx', 'Dockerfile');

/** `location [=] <path> { ... }` blocks (none of ours nest braces). */
function locations(text = conf()) {
  return [...text.matchAll(/location\s+(=\s*)?(\S+)\s*\{([^}]*)\}/g)]
    .map(([, exact, path, body]) => ({ exact: Boolean(exact), path, body }));
}

/** NGINX's choice for a URI: an exact match wins, otherwise the longest prefix. */
function route(uri, locs = locations()) {
  const path = uri.split('?')[0];
  const exact = locs.find((l) => l.exact && l.path === path);
  if (exact) return exact;
  return locs.filter((l) => !l.exact && path.startsWith(l.path)).sort((a, b) => b.path.length - a.path.length)[0];
}

/** Where a location sends a request: an upstream block, `set $var host:port` + proxy_pass, or static files. */
function target(loc) {
  const pass = loc.body.match(/proxy_pass\s+http:\/\/\$?([\w-]+)/);
  if (!pass) return { root: loc.body.match(/root\s+(\S+);/)?.[1] };
  const set = loc.body.match(new RegExp(`set\\s+\\$${pass[1]}\\s+([\\w-]+):(\\d+);`));
  return set ? { host: set[1], port: Number(set[2]) } : { upstream: pass[1] };
}

/** Every path frontend/src/api.js calls, with template parts filled in. */
function frontendCalls() {
  const src = read(ROOT, 'frontend', 'src', 'api.js');
  return [...src.matchAll(/(?:request|EventSource)\(\s*[`'"]([^`'"]+)[`'"]/g)]
    .map(([, p]) => p.replace(/\$\{[^}]*\}/g, 'x'));
}

const expected = {
  '/queue/': { upstream: 'ingress' }, '/bookings': { host: 'gateway' }, '/events': { host: 'query' }, '/auth/': { host: 'gateway' },
  '/admin/': { host: 'gateway' },
};

test('every API path the frontend calls is routed to its service', () => {
  const calls = frontendCalls();
  assert.ok(calls.length >= 6, `found only ${calls.length} calls in frontend/src/api.js`);
  for (const call of calls) {
    const [prefix, want] = Object.entries(expected).find(([p]) => call.startsWith(p)) ?? [];
    assert.ok(prefix, `frontend calls ${call}, which the test does not know about`);
    const got = target(route(call));
    for (const [k, v] of Object.entries(want)) assert.equal(got[k], v, `${call} goes to ${JSON.stringify(got)}`);
  }
});

test('proxied hosts exist in compose and listen on the port the proxy uses', () => {
  const services = compose().services;
  const ports = new Map(serviceDirs().map((s) => [s.name, s.port]));
  for (const loc of locations()) {
    const { host, port } = target(loc);
    if (!host) continue;
    assert.ok(services[host], `${loc.path} proxies to ${host}, which is not in compose`);
    assert.equal(port, ports.get(host), `${loc.path} uses ${host}:${port}`);
  }
});

test('sign-in (#77) goes to the gateway on the same origin as the app', () => {
  for (const path of ['/auth/code', '/auth/verify', '/auth/me', '/auth/logout']) {
    assert.deepEqual(target(route(path)), { host: 'gateway', port: 3003 }, path);
  }
});

test('SSE passes through without buffering', () => {
  const sse = route('/queue/stream?token=t');
  assert.equal(sse.path, '/queue/stream');
  assert.match(sse.body, /proxy_buffering off;/);
  assert.match(sse.body, /proxy_read_timeout\s+\d+[hm];/);
});

test('`/` serves the built React app, with a fallback to index.html', () => {
  const root = route('/');
  assert.equal(root.path, '/');
  const { root: dir } = target(root);
  assert.ok(dir, '`/` is not served from disk');
  assert.match(root.body, /try_files \$uri \/index\.html;/);
  assert.equal(target(route('/some/unknown/page')).root, dir);

  // The bundle is fingerprinted under /assets and loaded as an ES module, which needs a JS content type.
  assert.equal(target(route('/assets/index-abc.js')).root, dir);
  assert.match(conf(), /include \/etc\/nginx\/mime\.types;/);

  // The image puts Vite's output where NGINX serves it from.
  assert.match(dockerfile(), new RegExp(`COPY --from=\\w+ /app/frontend/dist ${dir}\\s`));
  assert.match(dockerfile(), /npm run build --workspace=frontend/);
});

test('compose builds the proxy image from infra/nginx/Dockerfile and keeps the config editable', () => {
  const { proxy } = compose().services;
  assert.deepEqual(proxy.build, { context: '..', dockerfile: 'infra/nginx/Dockerfile' });
  assert.deepEqual(proxy.ports, ['8080:8080']);
  assert.ok(proxy.volumes.includes('./nginx/nginx.conf:/etc/nginx/nginx.conf:ro'));
  assert.match(dockerfile(), /COPY infra\/nginx\/nginx\.conf \/etc\/nginx\/nginx\.conf/);
});

test('the build context lets in every file the Dockerfile copies, and no node_modules', () => {
  const ignore = read(INFRA, 'nginx', 'Dockerfile.dockerignore').split('\n').map((l) => l.trim());
  const allowed = ignore.filter((l) => l.startsWith('!')).map((l) => l.slice(1));
  assert.ok(ignore.includes('*'), 'context should be an allow-list');
  assert.ok(ignore.includes('frontend/node_modules'));
  for (const [, src] of dockerfile().matchAll(/^COPY (?!--from)(.+) \S+$/gm)) {
    for (const file of src.split(/\s+/)) {
      assert.ok(allowed.some((a) => file === a || file.startsWith(`${a}/`)), `${file} is excluded from the build context`);
      assert.ok(existsSync(join(ROOT, file)), `${file} does not exist`);
    }
  }
});
