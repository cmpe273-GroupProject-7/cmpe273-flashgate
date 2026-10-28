import { Redis } from 'ioredis';
import { randomBytes } from 'node:crypto';

export const REDIS_URL = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://localhost:6379';

/** Returns a connected client, or null if Redis isn't reachable (tests then skip instead of failing). */
export async function tryConnect() {
  const r = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
  r.on('error', () => {});
  try {
    await r.connect();
    await r.ping();
    return r;
  } catch {
    r.disconnect();
    return null;
  }
}

export const uniqueEvent = (name = 'evt') => `${name}-${randomBytes(4).toString('hex')}`;

export async function cleanup(redis, eventId) {
  const keys = await redis.keys(`{evt:${eventId}}:*`);
  if (keys.length) await redis.del(...keys);
}
