import { randomBytes } from 'node:crypto';

/**
 * Waiting-room queue (see contracts/redis-keys.md).
 *
 * All keys for one event share the hash tag {evt:<eventId>} so they live in one Redis Cluster slot
 * and the Lua script below can touch them atomically.
 *
 *   {evt:E}:seq            atomic global sequencer (INCR)
 *   {evt:E}:queue          sorted set, member = queue token, score = sequence number (FIFO)
 *   {evt:E}:user:<uid>     the user's queue token (a user holds at most one place in line)
 *   {evt:E}:owners         hash, queue token -> userId (admission needs it for the token's `sub`)
 *   {evt:E}:admitted       hash, queue token -> admission token (written by admission)
 *   {evt:E}:admit_rate     admission rate in users/second (written by admission, read for ETA)
 *   admission:used:<jti>   set by the gateway once a pass made a reservation; read here on re-join
 */

const ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/;

// Atomic join: sequencing + FIFO insert + one-place-per-user, in one round trip.
// Idempotent: a user who already holds a place gets the same token and sequence back.
const JOIN_LUA = `
local existing = redis.call('GET', KEYS[3])
if existing then
  local score = redis.call('ZSCORE', KEYS[2], existing)
  if score then
    return {existing, score, 0}
  end
  -- Token no longer in the queue: the user was admitted (or expired). join() decides whether to re-queue.
  return {existing, '-1', 0}
end
local seq = redis.call('INCR', KEYS[1])
redis.call('ZADD', KEYS[2], seq, ARGV[1])
redis.call('SET', KEYS[3], ARGV[1], 'EX', tonumber(ARGV[2]))
redis.call('HSET', KEYS[4], ARGV[1], ARGV[3])
return {ARGV[1], tostring(seq), 1}
`;

// Re-queue a user whose admission has run out (issue #92): a new place at the back of the line.
// Compare-and-swap on the user key, so concurrent re-joins (or a re-join racing a fresh join) create
// one new place; the losers get the winner's token. The old token's :admitted entry is kept as history.
// KEYS: seq, queue, user, owners. ARGV: old token, new token, user key TTL, userId.
const REJOIN_LUA = `
local current = redis.call('GET', KEYS[3])
if current and current ~= ARGV[1] then
  local score = redis.call('ZSCORE', KEYS[2], current)
  return {current, score or '-1', 0}
end
local seq = redis.call('INCR', KEYS[1])
redis.call('ZADD', KEYS[2], seq, ARGV[2])
redis.call('SET', KEYS[3], ARGV[2], 'EX', tonumber(ARGV[3]))
redis.call('HSET', KEYS[4], ARGV[2], ARGV[4])
return {ARGV[2], tostring(seq), 1}
`;

export const tag = (eventId) => `{evt:${eventId}}`;
export const keys = {
  seq: (e) => `${tag(e)}:seq`,
  queue: (e) => `${tag(e)}:queue`,
  user: (e, u) => `${tag(e)}:user:${u}`,
  owners: (e) => `${tag(e)}:owners`,
  admitted: (e) => `${tag(e)}:admitted`,
  admitRate: (e) => `${tag(e)}:admit_rate`,
};

// Written by the gateway when an admission token makes its reservation (contracts/redis-keys.md).
export const usedKey = (jti) => `admission:used:${jti}`;

export function isValidId(s) {
  return typeof s === 'string' && ID_RE.test(s);
}

/**
 * Expiry (ms) of an admission token, read from its `exp` claim without checking the signature.
 * Ingress has no signing secret and only needs to know whether the user's admission ran out; the gateway
 * still verifies the token. Returns null if the token can't be read.
 */
export function admissionTokenExpiryMs(admissionToken) {
  try {
    const exp = JSON.parse(Buffer.from(admissionToken.split('.')[1], 'base64url')).exp;
    return Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** The `jti` claim of an admission token, read without checking the signature (see above). Null if unreadable. */
export function admissionTokenJti(admissionToken) {
  try {
    const { jti } = JSON.parse(Buffer.from(admissionToken.split('.')[1], 'base64url'));
    return typeof jti === 'string' && jti ? jti : null;
  } catch {
    return null;
  }
}

/** Queue tokens are opaque to clients but carry the eventId so status calls can find the right keys. */
export function newQueueToken(eventId) {
  return `${Buffer.from(eventId).toString('base64url')}.${randomBytes(16).toString('base64url')}`;
}

export function eventIdFromToken(token) {
  if (typeof token !== 'string') return null;
  const [prefix, rest, ...extra] = token.split('.');
  if (!prefix || !rest || extra.length) return null;
  try {
    const eventId = Buffer.from(prefix, 'base64url').toString();
    return isValidId(eventId) ? eventId : null;
  } catch {
    return null;
  }
}

export class WaitingRoomQueue {
  /**
   * @param {import('ioredis').Redis} redis
   * @param {{ userKeyTtlSeconds?: number, defaultAdmitRate?: number, now?: () => number }} [opts]
   */
  constructor(redis, { userKeyTtlSeconds = 6 * 3600, defaultAdmitRate = 10, now = Date.now } = {}) {
    this.redis = redis;
    this.userKeyTtlSeconds = userKeyTtlSeconds;
    this.defaultAdmitRate = defaultAdmitRate;
    this.now = now;
    this.redis.defineCommand('wrJoin', { numberOfKeys: 4, lua: JOIN_LUA });
    this.redis.defineCommand('wrRejoin', { numberOfKeys: 4, lua: REJOIN_LUA });
  }

  /**
   * Join the waiting room. Returns { queueToken, sequence, position, state, alreadyJoined }.
   * A user who already holds a place, or whose admission token is still valid and unused, gets the same token back.
   * A user whose admission token has expired or was already used for a reservation (or whose token is EXPIRED) is
   * put back at the end of the line: one pass is one turn.
   */
  async join(eventId, userId) {
    if (!isValidId(eventId)) throw new BadInput('invalid eventId');
    if (!isValidId(userId)) throw new BadInput('invalid userId');

    const userKeys = [keys.seq(eventId), keys.queue(eventId), keys.user(eventId, userId), keys.owners(eventId)];
    let [token, score, created] = await this.redis.wrJoin(
      ...userKeys, newQueueToken(eventId), this.userKeyTtlSeconds, userId,
    );
    let status = await this.status(token);
    if (await this.#admissionRanOut(status)) {
      [token, score, created] = await this.redis.wrRejoin(
        ...userKeys, token, newQueueToken(eventId), this.userKeyTtlSeconds, userId,
      );
      status = await this.status(token);
    }
    return {
      queueToken: token,
      sequence: Number(score) > 0 ? Number(score) : null,
      position: status.position ?? null,
      state: status.state,
      alreadyJoined: created === 0,
    };
  }

  /** True if the user is out of line and holds no usable admission token: expired, or already used to reserve. */
  async #admissionRanOut(status) {
    if (status.state === 'EXPIRED') return true;
    if (status.state !== 'ADMITTED') return false;
    const expiresAt = admissionTokenExpiryMs(status.admissionToken);
    if (expiresAt !== null && expiresAt <= this.now()) return true;
    const jti = admissionTokenJti(status.admissionToken);
    return jti !== null && (await this.redis.exists(usedKey(jti))) === 1;
  }

  /** WAITING (with position + ETA) | ADMITTED (with admissionToken) | EXPIRED (unknown or finished token). */
  async status(queueToken) {
    const eventId = eventIdFromToken(queueToken);
    if (!eventId) throw new BadInput('invalid token');

    const [[, rank], [, admissionToken], [, rate]] = await this.redis
      .multi()
      .zrank(keys.queue(eventId), queueToken)
      .hget(keys.admitted(eventId), queueToken)
      .get(keys.admitRate(eventId))
      .exec();

    if (rank !== null) {
      const position = rank + 1;
      const perSecond = Number(rate) > 0 ? Number(rate) : this.defaultAdmitRate;
      return {
        state: 'WAITING',
        position,
        estimatedWaitSeconds: Math.ceil(position / perSecond),
      };
    }
    if (admissionToken) return { state: 'ADMITTED', admissionToken };
    return { state: 'EXPIRED' };
  }

  async depth(eventId) {
    return this.redis.zcard(keys.queue(eventId));
  }
}

export class BadInput extends Error {}
