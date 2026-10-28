import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signAdmissionToken, verifyAdmissionToken, signTestToken, TokenError } from '../src/index.js';

const secret = 'test-secret';
const who = { userId: 'alice', eventId: 'evt-1', queueToken: 'qt-1', seq: 7 };

test('sign -> verify round trip carries every contract claim', () => {
  const now = Date.UTC(2026, 10, 10, 18, 0, 0);
  const token = signAdmissionToken(who, { secret, ttlSeconds: 300, now });
  const claims = verifyAdmissionToken(token, { secret, now: now + 1000 });
  assert.equal(claims.iss, 'flashgate-admission');
  assert.equal(claims.sub, 'alice');
  assert.equal(claims.eid, 'evt-1');
  assert.equal(claims.qt, 'qt-1');
  assert.equal(claims.seq, 7);
  assert.match(claims.jti, /^[0-9a-f-]{36}$/);
  assert.equal(claims.exp - claims.iat, 300);
});

test('every token gets a fresh jti', () => {
  const a = verifyAdmissionToken(signAdmissionToken(who, { secret }), { secret });
  const b = verifyAdmissionToken(signAdmissionToken(who, { secret }), { secret });
  assert.notEqual(a.jti, b.jti);
});

test('rejects wrong secret, tampering and garbage as invalid_token', () => {
  const token = signAdmissionToken(who, { secret });
  const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof TokenError); return e.code; } return 'accepted'; };

  assert.equal(code(() => verifyAdmissionToken(token, { secret: 'other' })), 'invalid_token');
  const [h, , s] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...who, sub: 'mallory' })).toString('base64url');
  assert.equal(code(() => verifyAdmissionToken(`${h}.${forged}.${s}`, { secret })), 'invalid_token');
  assert.equal(code(() => verifyAdmissionToken('a.b', { secret })), 'invalid_token');
  assert.equal(code(() => verifyAdmissionToken(undefined, { secret })), 'invalid_token');
});

test('rejects an expired token as token_expired', () => {
  const now = Date.now();
  const token = signAdmissionToken(who, { secret, ttlSeconds: 60, now });
  assert.throws(() => verifyAdmissionToken(token, { secret, now: now + 61_000 }), { code: 'token_expired' });
});

test('signTestToken uses ADMISSION_SECRET and is accepted by verify', () => {
  const token = signTestToken({ userId: 'u1', eventId: 'evt-demo-1', secret });
  const claims = verifyAdmissionToken(token, { secret });
  assert.equal(claims.sub, 'u1');
  assert.equal(claims.eid, 'evt-demo-1');
  // default secret matches docker compose's dev default
  assert.ok(verifyAdmissionToken(signTestToken(), { secret: process.env.ADMISSION_SECRET ?? 'dev-only-change-me' }));
});
