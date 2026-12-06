import { signAdmissionToken } from '@flashgate/common';

/**
 * Moves users from the waiting room to "admitted", oldest first (see contracts/redis-keys.md).
 *
 *   {evt:E}:queue       sorted set, queue token -> sequence (written by ingress)
 *   {evt:E}:owners      hash, queue token -> userId (written by ingress, needed for the JWT `sub`)
 *   {evt:E}:admitted    hash, queue token -> admission token (written here, read by ingress)
 *   {evt:E}:admit_rate  current rate in users/second (written here, used by ingress for ETAs)
 *
 * Redis Lua has no HMAC, so a batch is: read the oldest N, sign their tokens in Node, then one script that
 * for each user does ZREM :queue + HSET :admitted only if the ZREM succeeded. A user is therefore never in
 * neither structure (ingress would report EXPIRED), and two admitters racing on the same batch never
 * admit anyone twice: the loser's ZREM returns 0 and its token is thrown away.
 */

// KEYS: queue, admitted, owners, leases, inflight, admission-order.
// ARGV: nowMs, leaseMs, maxInflight (-1 = unbounded), then (queueToken, admissionToken) pairs; '' = drop.
// Expired leases are cleared first, then users are admitted in the order given until the in-flight cap is
// reached; the rest stay in :queue untouched (their pre-signed tokens are thrown away). Because the cap is
// checked inside the script, any number of admission replicas together never exceed it.
const ADMIT_LUA = `
local now, leaseMs, cap = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', now)
local inflight = redis.call('ZCARD', KEYS[4])
local admitted, dropped = 0, 0
for i = 4, #ARGV, 2 do
  local isDrop = ARGV[i + 1] == ''
  if not isDrop and cap >= 0 and inflight >= cap then break end
  if redis.call('ZREM', KEYS[1], ARGV[i]) == 1 then
    if not isDrop then
      redis.call('HSET', KEYS[2], ARGV[i], ARGV[i + 1])
      redis.call('RPUSH', KEYS[6], ARGV[i])
      redis.call('ZADD', KEYS[4], now + leaseMs, ARGV[i])
      inflight = inflight + 1
      admitted = admitted + 1
    else
      dropped = dropped + 1
    end
    redis.call('HDEL', KEYS[3], ARGV[i])
  end
end
redis.call('SET', KEYS[5], inflight)
return {admitted, dropped, inflight}
`;

// KEYS: leases, inflight. ARGV: nowMs, queueToken. Ends a user's lease early (checkout finished or abandoned).
const RELEASE_LUA = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]))
local removed = redis.call('ZREM', KEYS[1], ARGV[2])
local inflight = redis.call('ZCARD', KEYS[1])
redis.call('SET', KEYS[2], inflight)
return {removed, inflight}
`;

export const tag = (eventId) => `{evt:${eventId}}`;
export const keys = {
  queue: (e) => `${tag(e)}:queue`,
  owners: (e) => `${tag(e)}:owners`,
  admitted: (e) => `${tag(e)}:admitted`,
  admissionOrder: (e) => `${tag(e)}:admission-order`,
  admitRate: (e) => `${tag(e)}:admit_rate`,
  inflight: (e) => `${tag(e)}:inflight`,
  leases: (e) => `${tag(e)}:leases`,
};
const QUEUE_KEY_RE = /^\{evt:([A-Za-z0-9_.@-]{1,64})\}:queue$/;

export class Admitter {
  /**
   * @param {import('ioredis').Redis} redis
   * @param {{ secret: string, tokenTtlSeconds?: number, maxInflight?: number, leaseSeconds?: number,
   *           now?: () => number }} opts
   *   maxInflight: cap on admitted users holding a lease (Infinity = no cap).
   *   leaseSeconds: how long an admitted user counts as in flight unless released earlier.
   */
  constructor(redis, { secret, tokenTtlSeconds = 300, maxInflight = Infinity, leaseSeconds = 600, now = Date.now }) {
    if (!secret) throw new Error('ADMISSION_SECRET is required');
    this.redis = redis;
    this.secret = secret;
    this.tokenTtlSeconds = tokenTtlSeconds;
    this.maxInflight = maxInflight;
    this.leaseMs = leaseSeconds * 1000;
    this.now = now;
    this.redis.defineCommand('admitBatch', { numberOfKeys: 6, lua: ADMIT_LUA });
    this.redis.defineCommand('releaseLease', { numberOfKeys: 2, lua: RELEASE_LUA });
  }

  #runAdmit(eventId, args) {
    const cap = Number.isFinite(this.maxInflight) ? Math.max(0, Math.floor(this.maxInflight)) : -1;
    return this.redis.admitBatch(
      keys.queue(eventId), keys.admitted(eventId), keys.owners(eventId), keys.leases(eventId), keys.inflight(eventId),
      keys.admissionOrder(eventId),
      this.now(), this.leaseMs, cap, ...args,
    );
  }

  /**
   * Admit up to n of the oldest waiting users, never taking the in-flight count above maxInflight.
   * Returns { admitted, dropped, inflight, users: [{ queueToken, userId, seq }] }.
   */
  async admit(eventId, n) {
    const head = n > 0 ? await this.redis.zrange(keys.queue(eventId), 0, n - 1, 'WITHSCORES') : [];
    if (head.length === 0) {
      // Nothing to admit, but still expire old leases so :inflight (and the gauge) keeps falling.
      const [, , inflight] = await this.#runAdmit(eventId, []);
      return { admitted: 0, dropped: 0, inflight, users: [] };
    }

    const tokens = head.filter((_, i) => i % 2 === 0);
    const owners = await this.redis.hmget(keys.owners(eventId), ...tokens);

    const args = [];
    const users = [];
    tokens.forEach((queueToken, i) => {
      const userId = owners[i];
      const seq = Number(head[i * 2 + 1]);
      // No owner means the entry predates the owners hash or is corrupt: drop it so it can't block the line.
      const admissionToken = userId
        ? signAdmissionToken({ userId, eventId, queueToken, seq }, { secret: this.secret, ttlSeconds: this.tokenTtlSeconds })
        : '';
      if (userId) users.push({ queueToken, userId, seq });
      args.push(queueToken, admissionToken);
    });

    const [admitted, dropped, inflight] = await this.#runAdmit(eventId, args);
    // If another admitter won some of these, or the in-flight cap stopped the batch early, `users`
    // over-reports; callers only use the counts.
    return { admitted, dropped, inflight, users };
  }

  /** End an admitted user's in-flight lease early. Returns { released: boolean, inflight }. */
  async release(eventId, queueToken) {
    const [removed, inflight] = await this.redis.releaseLease(
      keys.leases(eventId), keys.inflight(eventId), this.now(), queueToken,
    );
    return { released: removed === 1, inflight };
  }

  async setRate(eventId, rate) {
    await this.redis.set(keys.admitRate(eventId), String(rate));
  }

  /** Users still waiting in line for this event. */
  async depth(eventId) {
    return this.redis.zcard(keys.queue(eventId));
  }

  async inflight(eventId) {
    return Number(await this.redis.get(keys.inflight(eventId))) || 0;
  }

  /** Event ids that currently have a waiting-room queue. */
  async discoverEvents() {
    const found = new Set();
    let cursor = '0';
    do {
      const [next, batch] = await this.redis.scan(cursor, 'MATCH', '{evt:*}:queue', 'COUNT', 500);
      for (const key of batch) {
        const m = QUEUE_KEY_RE.exec(key);
        if (m) found.add(m[1]);
      }
      cursor = next;
    } while (cursor !== '0');
    return [...found];
  }
}
