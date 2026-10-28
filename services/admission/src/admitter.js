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

// KEYS: queue, admitted, owners. ARGV: (queueToken, admissionToken) pairs; '' = drop without admitting.
const ADMIT_LUA = `
local admitted, dropped = 0, 0
for i = 1, #ARGV, 2 do
  if redis.call('ZREM', KEYS[1], ARGV[i]) == 1 then
    if ARGV[i + 1] ~= '' then
      redis.call('HSET', KEYS[2], ARGV[i], ARGV[i + 1])
      admitted = admitted + 1
    else
      dropped = dropped + 1
    end
    redis.call('HDEL', KEYS[3], ARGV[i])
  end
end
return {admitted, dropped}
`;

export const tag = (eventId) => `{evt:${eventId}}`;
export const keys = {
  queue: (e) => `${tag(e)}:queue`,
  owners: (e) => `${tag(e)}:owners`,
  admitted: (e) => `${tag(e)}:admitted`,
  admitRate: (e) => `${tag(e)}:admit_rate`,
  inflight: (e) => `${tag(e)}:inflight`,
};
const QUEUE_KEY_RE = /^\{evt:([A-Za-z0-9_.@-]{1,64})\}:queue$/;

export class Admitter {
  /**
   * @param {import('ioredis').Redis} redis
   * @param {{ secret: string, tokenTtlSeconds?: number }} opts
   */
  constructor(redis, { secret, tokenTtlSeconds = 300 }) {
    if (!secret) throw new Error('ADMISSION_SECRET is required');
    this.redis = redis;
    this.secret = secret;
    this.tokenTtlSeconds = tokenTtlSeconds;
    this.redis.defineCommand('admitBatch', { numberOfKeys: 3, lua: ADMIT_LUA });
  }

  /** Admit up to n of the oldest waiting users. Returns { admitted, dropped, users: [{ queueToken, userId, seq }] }. */
  async admit(eventId, n) {
    if (n <= 0) return { admitted: 0, dropped: 0, users: [] };
    const head = await this.redis.zrange(keys.queue(eventId), 0, n - 1, 'WITHSCORES');
    if (head.length === 0) return { admitted: 0, dropped: 0, users: [] };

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

    const [admitted, dropped] = await this.redis.admitBatch(
      keys.queue(eventId), keys.admitted(eventId), keys.owners(eventId), ...args,
    );
    // If another admitter won some of these, `users` over-reports; callers only use the counts.
    return { admitted, dropped, users };
  }

  async setRate(eventId, rate) {
    await this.redis.set(keys.admitRate(eventId), String(rate));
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
