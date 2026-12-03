import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { authKeys, ipKey, emailHash, LIMITS } from '../src/auth.js';
import { tryConnect, listen, REDIS_URL } from './helpers.js';

const SESSION_SECRET = 'gateway-auth-test-secret';

/** Records every code instead of emailing it; `fail` makes the next send throw. */
function fakeMailer() {
  const sent = [];
  return { sent, fail: false, async sendCode(email, code, ttl) { if (this.fail) throw new Error('smtp down'); sent.push({ email, code, ttl }); } };
}

let redis;
let mailer;
let gateway;
let devGateway;
const emails = [];
const ips = [];
before(async () => {
  redis = await tryConnect();
  if (!redis) return;
  mailer = fakeMailer();
  const deps = { redis, secret: 'admission-secret', bookingUrl: 'http://127.0.0.1:9', sessionSecret: SESSION_SECRET };
  gateway = listen(buildApp({ ...deps, mailer }).app);
  devGateway = listen(buildApp({ ...deps, mailer, devCodes: true }).app);
});
after(async () => {
  const keys = [...emails.flatMap((e) => Object.values(authKeys(e))), ...ips.map(ipKey)];
  if (keys.length) await redis?.del(...keys);
  await gateway?.close();
  await devGateway?.close();
  await redis?.quit();
});

const skipIfNoRedis = (t) => { if (!redis) { t.skip(`Redis not reachable at ${REDIS_URL}`); return true; } };

/** A fresh address and client IP per test, so the rate limits of one test never touch another. */
function fresh() {
  const email = `user-${randomUUID()}@example.com`;
  emails.push(email);
  return { email, ip: newIp() };
}
/** A unique public-looking client address (IPv6 documentation range), cleaned up after the run. */
function newIp() {
  const hex = randomUUID().replace(/-/g, '');
  const ip = `2001:db8::${hex.slice(0, 4)}:${hex.slice(4, 8)}:${hex.slice(8, 12)}`;
  ips.push(ip);
  return ip;
}

async function requestCode(base, email, ip) {
  const res = await fetch(`${base}/auth/code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(ip ? { 'X-Forwarded-For': ip } : {}) },
    body: JSON.stringify({ email }),
  });
  return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json() };
}

test('a code is emailed and only its HMAC is stored, for 10 minutes', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, ip } = fresh();
  const res = await requestCode(gateway.base, `  ${email.toUpperCase()} `, ip);
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { sent: true, expiresInSeconds: LIMITS.codeTtlSeconds }, 'no devCode unless AUTH_DEV_CODES=true');

  const mail = mailer.sent.at(-1);
  assert.equal(mail.email, email, 'sent to the normalized address');
  assert.match(mail.code, /^[0-9]{6}$/);

  const stored = await redis.hgetall(authKeys(email).code);
  assert.match(stored.hmac, /^[0-9a-f]{64}$/);
  assert.notEqual(stored.hmac, mail.code);
  assert.equal(stored.attempts, '0');
  const ttl = await redis.ttl(authKeys(email).code);
  assert.ok(ttl > 590 && ttl <= 600, `ttl ${ttl}`);
});

test('AUTH_DEV_CODES returns the code in the response (local development and scripts)', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, ip } = fresh();
  const res = await requestCode(devGateway.base, email, ip);
  assert.equal(res.status, 202);
  assert.equal(res.body.devCode, mailer.sent.at(-1).code);
});

test('rejects a missing or malformed email without touching Redis', async (t) => {
  if (skipIfNoRedis(t)) return;
  const ip = newIp();
  for (const bad of [undefined, '', 'not-an-email', 'a@b', 'two@@example.com', `${'x'.repeat(250)}@example.com`, 42]) {
    const res = await requestCode(gateway.base, bad, ip);
    assert.equal(res.status, 400, `email ${bad}`);
    assert.equal(res.body.error, 'bad_request');
  }
  assert.equal(await redis.exists(ipKey(ip)), 0, 'bad requests do not count against the IP');
});

test('one code per email every 30 s: the second request gets 429 with Retry-After', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, ip } = fresh();
  assert.equal((await requestCode(gateway.base, email, ip)).status, 202);
  const second = await requestCode(gateway.base, email, ip);
  assert.equal(second.status, 429);
  assert.equal(second.body.error, 'rate_limited');
  assert.ok(Number(second.retryAfter) >= 1 && Number(second.retryAfter) <= LIMITS.cooldownSeconds);
});

test('at most 5 codes per email per hour, even after each cooldown ends', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, ip } = fresh();
  for (let i = 0; i < LIMITS.perEmailPerHour; i++) {
    assert.equal((await requestCode(gateway.base, email, ip)).status, 202, `code ${i + 1}`);
    await redis.del(authKeys(email).cooldown); // as if 30 s went by
  }
  const sixth = await requestCode(gateway.base, email, ip);
  assert.equal(sixth.status, 429);
  assert.ok(Number(sixth.retryAfter) > 3500, 'wait for the hour window');
});

test('at most 20 requests per client IP per 10 minutes, across different emails', async (t) => {
  if (skipIfNoRedis(t)) return;
  const ip = newIp();
  for (let i = 0; i < LIMITS.perIpPer10Min; i++) {
    const { email } = fresh();
    assert.equal((await requestCode(gateway.base, email, ip)).status, 202, `request ${i + 1}`);
  }
  const { email } = fresh();
  const over = await requestCode(gateway.base, email, ip);
  assert.equal(over.status, 429);
  assert.equal(await redis.exists(authKeys(email).code), 0, 'no code was made');
});

test('the client IP comes from the proxy, so a spoofed X-Forwarded-For does not dodge the limit', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email } = fresh();
  const real = newIp();
  // What nginx sends when a client fakes the header: "<fake>, <real client>". The fake entry is not trusted.
  await requestCode(gateway.base, email, `10.9.9.9, 1.2.3.4, ${real}`);
  assert.equal(await redis.get(ipKey(real)), '1');
  assert.equal(await redis.exists(ipKey('1.2.3.4')), 0);
});

test('a failed email returns 503 and lets the user ask again right away', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, ip } = fresh();
  mailer.fail = true;
  const res = await requestCode(gateway.base, email, ip);
  mailer.fail = false;
  assert.equal(res.status, 503);
  assert.equal(res.body.error, 'mail_unavailable');
  assert.equal(await redis.exists(authKeys(email).code), 0, 'no code left behind that nobody received');
  assert.equal((await requestCode(gateway.base, email, ip)).status, 202, 'no cooldown after a failed send');
});

test('no Redis key contains the email address', async (t) => {
  if (skipIfNoRedis(t)) return;
  const { email, ip } = fresh();
  await requestCode(gateway.base, email, ip);
  const keys = Object.values(authKeys(email));
  assert.ok(keys.every((k) => k.endsWith(emailHash(email)) && !k.includes('@')));
});
