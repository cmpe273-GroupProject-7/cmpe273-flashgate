import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { verifySession, userIdForEmail, signTestSession, signTestToken } from '@flashgate/common';
import { buildApp } from '../src/app.js';
import { authKeys, ipKey, LIMITS } from '../src/auth.js';
import { tryConnect, listen, fakeMailer, REDIS_URL } from './helpers.js';

const SESSION_SECRET = 'gateway-signin-test-secret';

let redis;
let mailer;
let gateway;
let secureGateway;
const emails = [];
const ip = `2001:db8::5e55:${randomUUID().slice(0, 4)}`;
before(async () => {
  redis = await tryConnect();
  if (!redis) return;
  mailer = fakeMailer();
  const deps = { redis, secret: 'admission-secret', bookingUrl: 'http://127.0.0.1:9', sessionSecret: SESSION_SECRET, mailer };
  gateway = listen(buildApp({ ...deps, sessionTtlSeconds: 3600, authLimits: { perIpPer10Min: 1000 } }).app);
  secureGateway = listen(buildApp({ ...deps, cookieSecure: true, authLimits: { perIpPer10Min: 1000 } }).app);
});
after(async () => {
  const keys = [...emails.flatMap((e) => Object.values(authKeys(e))), ipKey(ip)];
  await redis?.del(...keys);
  await gateway?.close();
  await secureGateway?.close();
  await redis?.quit();
});

const skipIfNoRedis = (t) => { if (!redis) { t.skip(`Redis not reachable at ${REDIS_URL}`); return true; } };

function post(base, path, body, headers = {}) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** Ask for a code for a fresh address; returns { email, code } as the user would read it from the email. */
async function emailedCode(base = gateway.base) {
  const email = `signin-${randomUUID()}@example.com`;
  emails.push(email);
  assert.equal((await post(base, '/auth/code', { email })).status, 202);
  return { email, code: mailer.sent.at(-1).code };
}

const verify = (email, code, base = gateway.base) => post(base, '/auth/verify', { email, code });
const wrong = (code) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
const cookieFrom = (res) => res.headers.get('set-cookie')?.split(';')[0];

test('the right code signs the user in: 200, user id, and an HttpOnly session cookie', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, code } = await emailedCode();
  const res = await verify(email.toUpperCase(), code);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { userId: userIdForEmail(email), email });
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const setCookie = res.headers.get('set-cookie');
  assert.match(setCookie, /^fg_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=3600$/);
  const claims = verifySession(cookieFrom(res).slice('fg_session='.length), { secret: SESSION_SECRET });
  assert.equal(claims.sub, userIdForEmail(email));
  assert.equal(claims.exp - claims.iat, 3600);
});

test('a code works once', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, code } = await emailedCode();
  assert.equal((await verify(email, code)).status, 200);
  const again = await verify(email, code);
  assert.equal(again.status, 401);
  assert.equal((await again.json()).error, 'invalid_code');
});

test('a wrong code is 401 and counts; the 5th wrong try burns the code', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, code } = await emailedCode();
  for (let i = 1; i < LIMITS.maxAttempts; i++) {
    const res = await verify(email, wrong(code));
    assert.equal(res.status, 401, `try ${i}`);
    assert.equal(await redis.hget(authKeys(email).code, 'attempts'), String(i));
  }
  const last = await verify(email, wrong(code));
  assert.equal(last.status, 429);
  assert.equal((await last.json()).error, 'too_many_attempts');
  assert.equal((await verify(email, code)).status, 401, 'even the right code is dead now');
});

test('parallel guesses cannot get more than 5 tries at one code', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, code } = await emailedCode();
  const guesses = Array.from({ length: 40 }, (_, i) => String((Number(code) + 1 + i) % 1_000_000).padStart(6, '0'));
  const statuses = (await Promise.all(guesses.map((g) => verify(email, g)))).map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 429).length, 1, 'exactly one request burns it');
  assert.equal(statuses.filter((s) => s === 401).length, 39);
  assert.equal(await redis.exists(authKeys(email).code), 0);
});

test('a code only works for the address it was sent to', async (t) => {
  if (skipIfNoRedis(t)) return;
  const alice = await emailedCode();
  const bob = await emailedCode();
  assert.equal((await verify(bob.email, alice.code)).status, alice.code === bob.code ? 200 : 401);
  assert.equal((await verify(alice.email, alice.code)).status, 200);
});

test('400 for a missing or malformed email or code, and for a form-encoded body', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email } = await emailedCode();
  for (const body of [{}, { email }, { email, code: '12345' }, { email, code: 123456 }, { email: 'nope', code: '123456' }]) {
    assert.equal((await post(gateway.base, '/auth/verify', body)).status, 400, JSON.stringify(body));
  }
  const form = await post(gateway.base, '/auth/verify', `email=${encodeURIComponent(email)}&code=123456`,
    { 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(form.status, 400, 'only JSON is read, so another site cannot post a form here');
});

test('/auth/me reports the signed-in user, and 401 without a valid session', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, code } = await emailedCode();
  const cookie = cookieFrom(await verify(email, code));
  const me = await fetch(`${gateway.base}/auth/me`, { headers: { Cookie: cookie } });
  assert.equal(me.status, 200);
  assert.deepEqual(await me.json(), { userId: userIdForEmail(email), email, isAdmin: false });

  for (const headers of [{}, { Cookie: 'fg_session=forged' },
    { Cookie: `fg_session=${signTestSession({ email, secret: 'some-other-secret' })}` },
    { Cookie: `fg_session=${signTestToken({ userId: userIdForEmail(email), secret: SESSION_SECRET })}` }]) {
    const res = await fetch(`${gateway.base}/auth/me`, { headers });
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.equal((await res.json()).error, 'not_signed_in');
  }
});

test('logout clears the cookie', async (t) => {
  if (skipIfNoRedis(t)) return;
  const res = await post(gateway.base, '/auth/logout', {});
  assert.equal(res.status, 204);
  assert.match(res.headers.get('set-cookie'), /^fg_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0$/);
});

test('COOKIE_SECURE adds Secure to the session cookie and to logout', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, code } = await emailedCode(secureGateway.base);
  assert.match((await verify(email, code, secureGateway.base)).headers.get('set-cookie'), /; Secure$/);
  assert.match((await post(secureGateway.base, '/auth/logout', {})).headers.get('set-cookie'), /; Secure$/);
});

test('sign-in outcomes are counted in /metrics', async (t) => {
  if (skipIfNoRedis(t)) return;
  const metrics = await (await fetch(`${gateway.base}/metrics`)).text();
  assert.match(metrics, /gateway_auth_requests_total\{step="code",outcome="sent"[^}]*\} \d+/);
  assert.match(metrics, /gateway_auth_requests_total\{step="verify",outcome="signed_in"[^}]*\} \d+/);
  assert.match(metrics, /gateway_auth_requests_total\{step="verify",outcome="invalid_code"[^}]*\} \d+/);
});
