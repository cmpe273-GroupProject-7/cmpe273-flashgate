import { createHash, createHmac, randomInt } from 'node:crypto';
import { normalizeEmail, userIdForEmail, signSession, log } from '@flashgate/common';
import { GatewayError } from './guard.js';

/**
 * Passwordless sign-in (#77, contracts/openapi/auth.yaml): the user asks for a 6-digit code, gets it by email and
 * trades it for a session cookie. Nothing secret is stored: Redis keeps only an HMAC of the code, for 10 minutes.
 * The Redis keys are in contracts/redis-keys.md; none of them contains an email address.
 */

export const LIMITS = Object.freeze({
  codeTtlSeconds: 600,
  maxAttempts: 5,
  cooldownSeconds: 30,
  perEmailPerHour: 5,
  perIpPer10Min: 20,
});

export const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/; // also checks a ticket transfer's recipient (#145)

/** Hex SHA-256 of the lowercased email: the `<emailHash>` in the auth Redis keys. */
export function emailHash(email) {
  return createHash('sha256').update(normalizeEmail(email)).digest('hex');
}

export function authKeys(email) {
  const h = emailHash(email);
  return { code: `auth:code:${h}`, cooldown: `auth:cooldown:${h}`, emailRate: `auth:rate:email:${h}` };
}

export const ipKey = (ip) => `auth:rate:ip:${ip}`;

/** 429 with how long to wait; app.js turns retryAfter into a Retry-After header. */
export class RateLimited extends GatewayError {
  constructor(code, retryAfter) {
    super(429, code);
    this.retryAfter = Math.max(1, retryAfter);
  }
}

// KEYS: ip rate, cooldown, email rate, code. ARGV: ip max, ip window, cooldown, email max, email window, hmac, code ttl.
// One script so two requests at the same moment cannot both pass a limit. Returns {'ok', 0} or {'rate_limited', ttl}.
// The keys are not hash-tagged together: FlashGate runs one Redis node (see contracts/redis-keys.md).
const REQUEST_CODE = `
local ip = redis.call('INCR', KEYS[1])
if ip == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
if ip > tonumber(ARGV[1]) then return {'rate_limited', redis.call('TTL', KEYS[1])} end
if redis.call('EXISTS', KEYS[2]) == 1 then return {'rate_limited', redis.call('TTL', KEYS[2])} end
if tonumber(redis.call('GET', KEYS[3]) or '0') >= tonumber(ARGV[4]) then
  return {'rate_limited', redis.call('TTL', KEYS[3])}
end
redis.call('SET', KEYS[2], '1', 'EX', ARGV[3])
if redis.call('INCR', KEYS[3]) == 1 then redis.call('EXPIRE', KEYS[3], ARGV[5]) end
redis.call('DEL', KEYS[4])
redis.call('HSET', KEYS[4], 'hmac', ARGV[6], 'attempts', 0)
redis.call('EXPIRE', KEYS[4], ARGV[7])
return {'ok', 0}
`;

// KEYS: code. ARGV: hmac of the given code, max attempts. Compare and burn in one step, so a correct code works
// exactly once and parallel guesses cannot get more than maxAttempts tries between them.
const VERIFY_CODE = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 'invalid_code' end
if redis.call('HGET', KEYS[1], 'hmac') == ARGV[1] then
  redis.call('DEL', KEYS[1])
  return 'ok'
end
if redis.call('HINCRBY', KEYS[1], 'attempts', 1) >= tonumber(ARGV[2]) then
  redis.call('DEL', KEYS[1])
  return 'too_many_attempts'
end
return 'invalid_code'
`;

export class AuthService {
  /**
   * @param {import('ioredis').Redis} redis
   * @param {{ secret: string, mailer: { sendCode(email: string, code: string, ttlSeconds: number): Promise<unknown> },
   *           devCodes?: boolean, limits?: Partial<typeof LIMITS>, sessionTtlSeconds?: number }} opts
   */
  constructor(redis, { secret, mailer, devCodes = false, limits = {}, sessionTtlSeconds = 43200 }) {
    if (!secret) throw new Error('auth needs a session secret');
    this.redis = redis;
    this.secret = secret;
    this.mailer = mailer;
    this.devCodes = devCodes;
    this.limits = { ...LIMITS, ...limits };
    this.sessionTtlSeconds = sessionTtlSeconds;
    redis.defineCommand('authRequestCode', { numberOfKeys: 4, lua: REQUEST_CODE });
    redis.defineCommand('authVerifyCode', { numberOfKeys: 1, lua: VERIFY_CODE });
  }

  /** The HMAC stored in place of the code. Bound to the email, so a code only works for the address it was sent to. */
  codeHmac(email, code) {
    return createHmac('sha256', this.secret).update(`signin-code:${emailHash(email)}:${code}`).digest('hex');
  }

  /** Make, store and email a code. Returns the 202 body. */
  async requestCode(rawEmail, ip) {
    const email = normalizeEmail(rawEmail);
    if (email.length > 254 || !EMAIL.test(email)) throw new GatewayError(400, 'bad_request', 'a valid email is required');

    const L = this.limits;
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const keys = authKeys(email);
    const [outcome, ttl] = await this.redis.authRequestCode(
      ipKey(ip || 'unknown'), keys.cooldown, keys.emailRate, keys.code,
      L.perIpPer10Min, 600, L.cooldownSeconds, L.perEmailPerHour, 3600, this.codeHmac(email, code), L.codeTtlSeconds,
    );
    if (outcome !== 'ok') throw new RateLimited('rate_limited', ttl);

    try {
      await this.mailer.sendCode(email, code, L.codeTtlSeconds);
    } catch (err) {
      // Undo so the user can ask again right away; the hourly count keeps this one (it still cost a send).
      await this.redis.del(keys.code, keys.cooldown);
      log('gateway', 'error', 'sign-in email failed', { message: err.message });
      throw new GatewayError(503, 'mail_unavailable', 'could not send the sign-in email, try again shortly');
    }
    return { sent: true, expiresInSeconds: L.codeTtlSeconds, ...(this.devCodes ? { devCode: code } : {}) };
  }

  /**
   * Trade a code for a session. Wrong, expired and already used codes all get the same 401, so the answer
   * does not tell a guesser which it was. Returns { userId, email, token }.
   */
  async verifyCode(rawEmail, code) {
    const email = normalizeEmail(rawEmail);
    if (email.length > 254 || !EMAIL.test(email) || typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) {
      throw new GatewayError(400, 'bad_request', 'email and a 6-digit code are required');
    }
    const outcome = await this.redis.authVerifyCode(authKeys(email).code, this.codeHmac(email, code), this.limits.maxAttempts);
    if (outcome === 'too_many_attempts') throw new GatewayError(429, 'too_many_attempts', 'too many wrong codes, ask for a new one');
    if (outcome !== 'ok') throw new GatewayError(401, 'invalid_code', 'wrong or expired code');
    const token = signSession({ email }, { secret: this.secret, ttlSeconds: this.sessionTtlSeconds });
    return { userId: userIdForEmail(email), email, token };
  }
}
