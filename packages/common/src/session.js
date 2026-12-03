import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Sign-in sessions (contracts/session.md, #77): an HS256 JWT in the HttpOnly cookie `fg_session`. The gateway
 * issues it after the user proves they own an email with a one-time code; the gateway and ingress check it.
 * No password is stored anywhere. Plain node:crypto, like admission-token.js, so every service shares one copy.
 */

export const SESSION_ISSUER = 'flashgate-auth';
export const SESSION_COOKIE = 'fg_session';
export const DEFAULT_SESSION_SECRET = 'dev-only-session-secret';
const HEADER = b64json({ alg: 'HS256', typ: 'JWT' });

function b64json(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function hmac(data, secret) {
  return createHmac('sha256', secret).update(data).digest();
}

export class SessionError extends Error {
  /** @param {'invalid_session' | 'session_expired'} code */
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

export function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

/**
 * The user id for an email: `u_` + 22 base64url chars of SHA-256(email). The same on every sign-in, a valid
 * `userId` everywhere (`^[A-Za-z0-9_.@-]{1,64}$`), and it does not reveal the address.
 */
export function userIdForEmail(email) {
  return `u_${createHash('sha256').update(normalizeEmail(email)).digest('base64url').slice(0, 22)}`;
}

/**
 * @param {{ email: string }} who
 * @param {{ secret: string, ttlSeconds?: number, now?: number }} opts
 */
export function signSession({ email }, { secret, ttlSeconds = 43200, now = Date.now() }) {
  if (!secret) throw new Error('session secret is required');
  const iat = Math.floor(now / 1000);
  const claims = { iss: SESSION_ISSUER, sub: userIdForEmail(email), email: normalizeEmail(email), iat, exp: iat + ttlSeconds };
  const body = `${HEADER}.${b64json(claims)}`;
  return `${body}.${hmac(body, secret).toString('base64url')}`;
}

/** Check signature, issuer and expiry. Returns the claims; throws SessionError otherwise. */
export function verifySession(token, { secret, now = Date.now() }) {
  if (typeof token !== 'string') throw new SessionError('invalid_session', 'missing session');
  const parts = token.split('.');
  if (parts.length !== 3) throw new SessionError('invalid_session', 'malformed');
  const [header, payload, sig] = parts;

  const expected = hmac(`${header}.${payload}`, secret);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new SessionError('invalid_session', 'bad signature');
  }
  let claims;
  try {
    if (JSON.parse(Buffer.from(header, 'base64url')).alg !== 'HS256') throw new Error('alg');
    claims = JSON.parse(Buffer.from(payload, 'base64url'));
  } catch {
    throw new SessionError('invalid_session', 'malformed');
  }
  // The issuer check keeps an admission token (same algorithm, maybe the same dev secret) from passing as a session.
  if (claims.iss !== SESSION_ISSUER || typeof claims.sub !== 'string' || typeof claims.exp !== 'number') {
    throw new SessionError('invalid_session', 'missing claims');
  }
  if (Math.floor(now / 1000) >= claims.exp) throw new SessionError('session_expired');
  return claims;
}

/** One cookie's value from a Cookie header, or null. */
export function readCookie(header, name = SESSION_COOKIE) {
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

/** The request's session claims, or null when there is no valid session cookie. */
export function sessionFromRequest(req, { secret, now }) {
  const token = readCookie(req.headers?.cookie);
  if (!token) return null;
  try {
    return verifySession(token, { secret, now });
  } catch {
    return null;
  }
}

/** Set-Cookie value for a new session. `secure` adds Secure (HTTPS only). */
export function sessionCookie(token, { ttlSeconds = 43200, secure = false } = {}) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttlSeconds}${secure ? '; Secure' : ''}`;
}

/** Set-Cookie value that removes the session. */
export function clearSessionCookie({ secure = false } = {}) {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

/** A valid session token without the emailed code (tests, k6). Uses SESSION_SECRET like the real services. */
export function signTestSession({
  email = 'test@example.com',
  secret = process.env.SESSION_SECRET ?? DEFAULT_SESSION_SECRET,
  ttlSeconds,
  now,
} = {}) {
  return signSession({ email }, { secret, ttlSeconds, now });
}
