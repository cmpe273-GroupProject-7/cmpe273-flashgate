import { verifyAdmissionToken, TokenError } from '@flashgate/common';

/**
 * Admission-token checks for POST /bookings/reserve (contracts/admission-token.md), in this order:
 *
 *   1. signature, issuer, expiry              -> 401 invalid_token / token_expired   (verifyAdmissionToken)
 *   2. request shape + Idempotency-Key        -> 400 bad_request
 *   3. token's sub/eid == body userId/eventId -> 403 wrong_user_or_event
 *   4. single use: admission:used:<jti>       -> 409 token_already_used
 *
 * 2 and 3 run before 4 so a malformed or mismatched request does not burn the real user's token.
 *
 * Single use stores the Idempotency-Key that consumed the token. A retry with the same key gets through (booking
 * replays the stored response, so a lost reply is safe to retry); any other key gets 409.
 */

const ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[!-~]{1,200}$/; // printable ASCII, no spaces
export const MAX_QUANTITY = 4;

// KEYS[1] admission:used:<jti>. ARGV: idempotency key, ttl seconds. Returns 1 first use, 2 same-key retry, 0 used.
const CONSUME_LUA = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', tonumber(ARGV[2])) then
  return 1
end
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return 2
end
return 0
`;

export const usedKey = (jti) => `admission:used:${jti}`;

export class GatewayError extends Error {
  /** @param {number} status HTTP status  @param {string} code JSON `error` field (contract error codes) */
  constructor(status, code, message = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class AdmissionGuard {
  /**
   * @param {import('ioredis').Redis} redis
   * @param {{ secret: string }} opts
   */
  constructor(redis, { secret }) {
    if (!secret) throw new Error('ADMISSION_SECRET is required');
    this.redis = redis;
    this.secret = secret;
    this.redis.defineCommand('gwConsumeToken', { numberOfKeys: 1, lua: CONSUME_LUA });
  }

  /**
   * Run every check for one reserve request. Returns the verified claims and whether this was a same-key retry.
   * @param {{ authorization?: string, idempotencyKey?: string, body?: any, now?: number }} req
   * @returns {Promise<{ claims: Record<string, any>, retry: boolean }>}
   */
  async check({ authorization, idempotencyKey, body, now = Date.now() }) {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? '');
    if (!match) throw new GatewayError(401, 'invalid_token', 'missing Authorization: Bearer <admission token>');
    let claims;
    try {
      claims = verifyAdmissionToken(match[1], { secret: this.secret, now });
    } catch (err) {
      if (err instanceof TokenError) throw new GatewayError(401, err.code, err.message);
      throw err;
    }

    const { eventId, userId, quantity } = body ?? {};
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
      throw new GatewayError(400, 'bad_request', 'Idempotency-Key header is required (1-200 printable characters)');
    }
    if (typeof eventId !== 'string' || !ID_RE.test(eventId)) throw new GatewayError(400, 'bad_request', `eventId must match ${ID_RE}`);
    if (typeof userId !== 'string' || !ID_RE.test(userId)) throw new GatewayError(400, 'bad_request', `userId must match ${ID_RE}`);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new GatewayError(400, 'bad_request', `quantity must be an integer 1-${MAX_QUANTITY}`);
    }

    if (claims.sub !== userId || claims.eid !== eventId) {
      throw new GatewayError(403, 'wrong_user_or_event', 'admission token was issued for a different user or event');
    }

    const ttl = Math.max(1, claims.exp - Math.floor(now / 1000));
    const outcome = await this.redis.gwConsumeToken(usedKey(claims.jti), idempotencyKey, ttl);
    if (outcome === 0) throw new GatewayError(409, 'token_already_used', 'admission token was already used for another reservation');
    return { claims, retry: outcome === 2 };
  }
}
