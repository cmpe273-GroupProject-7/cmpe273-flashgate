import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  signSession, verifySession, userIdForEmail, readCookie, sessionFromRequest, sessionCookie, clearSessionCookie,
  signTestSession, signTestToken, SessionError, SESSION_COOKIE,
} from '../src/index.js';

const secret = 'test-session-secret';
const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof SessionError); return e.code; } return 'accepted'; };

test('sign -> verify round trip carries the user id, email and expiry', () => {
  const now = Date.UTC(2026, 11, 1, 18, 0, 0);
  const claims = verifySession(signSession({ email: ' Alice@Example.com ' }, { secret, ttlSeconds: 600, now }), { secret, now: now + 1000 });
  assert.equal(claims.iss, 'flashgate-auth');
  assert.equal(claims.sub, userIdForEmail('alice@example.com'));
  assert.equal(claims.email, 'alice@example.com');
  assert.equal(claims.exp - claims.iat, 600);
});

test('the user id is stable, ignores case and spaces, is a valid userId and hides the address', () => {
  const id = userIdForEmail('Alice@Example.com');
  assert.equal(id, userIdForEmail('  alice@example.com'));
  assert.notEqual(id, userIdForEmail('bob@example.com'));
  assert.match(id, /^u_[A-Za-z0-9_-]{22}$/);
  assert.match(id, /^[A-Za-z0-9_.@-]{1,64}$/);
  assert.ok(!id.includes('alice'));
});

test('rejects a wrong secret, tampering, garbage and an expired session', () => {
  const now = Date.now();
  const token = signSession({ email: 'alice@example.com' }, { secret, ttlSeconds: 60, now });
  assert.equal(code(() => verifySession(token, { secret: 'other' })), 'invalid_session');
  const [h, , s] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ iss: 'flashgate-auth', sub: 'u_mallory', exp: now / 1000 + 600 })).toString('base64url');
  assert.equal(code(() => verifySession(`${h}.${forged}.${s}`, { secret })), 'invalid_session');
  assert.equal(code(() => verifySession('a.b', { secret })), 'invalid_session');
  assert.equal(code(() => verifySession(undefined, { secret })), 'invalid_session');
  assert.equal(code(() => verifySession(token, { secret, now: now + 61_000 })), 'session_expired');
});

test('an admission token is never accepted as a session, even with the same secret', () => {
  const admission = signTestToken({ userId: 'alice', secret });
  assert.equal(code(() => verifySession(admission, { secret })), 'invalid_session');
});

test('reads the session cookie among others and ignores bad ones', () => {
  const token = signSession({ email: 'alice@example.com' }, { secret });
  assert.equal(readCookie(`theme=dark; ${SESSION_COOKIE}=${token}; other=1`), token);
  assert.equal(readCookie('theme=dark'), null);
  assert.equal(readCookie(undefined), null);
  assert.equal(sessionFromRequest({ headers: { cookie: `${SESSION_COOKIE}=${token}` } }, { secret }).email, 'alice@example.com');
  assert.equal(sessionFromRequest({ headers: { cookie: `${SESSION_COOKIE}=nope` } }, { secret }), null);
  assert.equal(sessionFromRequest({ headers: {} }, { secret }), null);
});

test('the cookie is HttpOnly and SameSite=Lax, Secure only on HTTPS, and clearing expires it', () => {
  const set = sessionCookie('t', { ttlSeconds: 3600 });
  assert.match(set, /^fg_session=t; Path=\/; HttpOnly; SameSite=Lax; Max-Age=3600$/);
  assert.match(sessionCookie('t', { secure: true }), /; Secure$/);
  assert.match(clearSessionCookie(), /^fg_session=; .*Max-Age=0$/);
});

test('signTestSession is accepted by verifySession with the same secret', () => {
  assert.equal(verifySession(signTestSession({ email: 'k6@example.com', secret }), { secret }).sub, userIdForEmail('k6@example.com'));
});
