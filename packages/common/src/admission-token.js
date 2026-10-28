import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * Admission token (contracts/admission-token.md): HS256 JWT signed by admission, verified by gateway.
 * Plain node:crypto so admission, gateway, tests and k6 seeding share one implementation.
 */

export const ISSUER = 'flashgate-admission';
const HEADER = b64json({ alg: 'HS256', typ: 'JWT' });

function b64json(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function hmac(data, secret) {
  return createHmac('sha256', secret).update(data).digest();
}

export class TokenError extends Error {
  /** @param {'invalid_token' | 'token_expired'} code matches gateway's 401 error codes */
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

/**
 * Sign an admission token.
 * @param {{ userId: string, eventId: string, queueToken: string, seq: number }} who
 * @param {{ secret: string, ttlSeconds?: number, now?: number, jti?: string }} opts
 */
export function signAdmissionToken({ userId, eventId, queueToken, seq }, { secret, ttlSeconds = 300, now = Date.now(), jti = randomUUID() }) {
  if (!secret) throw new Error('admission token secret is required');
  const iat = Math.floor(now / 1000);
  const claims = { iss: ISSUER, sub: userId, eid: eventId, qt: queueToken, seq, jti, iat, exp: iat + ttlSeconds };
  const body = `${HEADER}.${b64json(claims)}`;
  return `${body}.${hmac(body, secret).toString('base64url')}`;
}

/**
 * Check signature, issuer and expiry. Returns the claims; throws TokenError otherwise.
 * User/event binding and single use (SET admission:used:<jti> NX) are the gateway's job.
 */
export function verifyAdmissionToken(token, { secret, now = Date.now() }) {
  if (typeof token !== 'string') throw new TokenError('invalid_token', 'missing token');
  const parts = token.split('.');
  if (parts.length !== 3) throw new TokenError('invalid_token', 'malformed');
  const [header, payload, sig] = parts;

  const expected = hmac(`${header}.${payload}`, secret);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new TokenError('invalid_token', 'bad signature');
  }

  let claims;
  try {
    if (JSON.parse(Buffer.from(header, 'base64url')).alg !== 'HS256') throw new Error('alg');
    claims = JSON.parse(Buffer.from(payload, 'base64url'));
  } catch {
    throw new TokenError('invalid_token', 'malformed');
  }
  if (claims.iss !== ISSUER || typeof claims.jti !== 'string' || typeof claims.exp !== 'number') {
    throw new TokenError('invalid_token', 'missing claims');
  }
  if (Math.floor(now / 1000) >= claims.exp) throw new TokenError('token_expired');
  return claims;
}

/**
 * Mint a valid token without going through the waiting room (gateway tests, k6 seeding).
 * Uses ADMISSION_SECRET / ADMISSION_TOKEN_TTL_SECONDS like the real services, so a running gateway accepts it.
 */
export function signTestToken({
  userId = 'test-user',
  eventId = 'evt-demo-1',
  queueToken = 'test-queue-token',
  seq = 0,
  secret = process.env.ADMISSION_SECRET ?? 'dev-only-change-me',
  ttlSeconds = Number(process.env.ADMISSION_TOKEN_TTL_SECONDS ?? 300),
  now,
  jti,
} = {}) {
  return signAdmissionToken({ userId, eventId, queueToken, seq }, { secret, ttlSeconds, now, jti });
}
