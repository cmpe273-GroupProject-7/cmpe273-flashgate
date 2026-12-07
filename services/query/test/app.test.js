import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { buildApp } from '../src/app.js';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const eventId = `query-test-${randomUUID()}`;
const availabilityKey = `{evt:${eventId}}:avail`;

let redis;
let server;
let base;

before(async () => {
  redis = new Redis(REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    retryStrategy: () => null
  });

  try {
    await redis.connect();
    await redis.ping();
  } catch {
    redis.disconnect();
    redis = null;
    return;
  }

  const { app } = buildApp({ redis });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (redis) await redis.del(availabilityKey);
  if (server) {
    await new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve())
    );
  }
  if (redis) await redis.quit();
});

function requireRedis(t) {
  if (!redis) {
    t.skip(`Redis unavailable at ${REDIS_URL}`);
    return false;
  }
  return true;
}

test('GET /events returns a valid events response', async (t) => {
  if (!requireRedis(t)) return;

  const response = await fetch(`${base}/events`);
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.ok(Array.isArray(body.events));
});

test('GET /events/:eventId/availability returns ticket counts', async (t) => {
  if (!requireRedis(t)) return;

  await redis.hset(availabilityKey, {
    available: '100',
    held: '10',
    sold: '25'
  });

  const response = await fetch(`${base}/events/${eventId}/availability`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    eventId,
    available: 100,
    held: 10,
    sold: 25,
    sections: []
  }, 'counts written before #134 have no sections field and read as no sections');
});

test('GET availability returns per-section counts (#134)', async (t) => {
  if (!requireRedis(t)) return;

  const floor = {
    id: 'evt-x:floor', name: 'Floor', tier: 'Floor', priceCents: 12000,
    mapShapeId: 'floor', viewImage: null, available: 60, held: 10, sold: 30
  };
  const upper = {
    id: 'evt-x:upper', name: 'Upper Bowl', tier: 'Upper', priceCents: 5000,
    mapShapeId: null, viewImage: '/views/upper.jpg', available: 40, held: 0, sold: 0
  };
  await redis.del(availabilityKey);
  await redis.hset(availabilityKey, {
    available: '100',
    held: '10',
    sold: '30',
    sections: JSON.stringify([floor, upper])
  });

  const response = await fetch(`${base}/events/${eventId}/availability`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    eventId,
    available: 100,
    held: 10,
    sold: 30,
    sections: [floor, upper]
  });
});

test('GET availability rejects malformed section data', async (t) => {
  if (!requireRedis(t)) return;

  for (const sections of ['not json', '{"id":"a"}', JSON.stringify([{ id: 'a', name: 'A', tier: 'A', priceCents: 1, available: -1, held: 0, sold: 0, mapShapeId: null, viewImage: null }])]) {
    await redis.del(availabilityKey);
    await redis.hset(availabilityKey, { available: '1', held: '0', sold: '0', sections });

    const response = await fetch(`${base}/events/${eventId}/availability`);
    assert.equal(response.status, 500, `sections=${sections}`);
    assert.deepEqual(await response.json(), { error: 'Invalid availability data' });
  }
});

test('GET availability returns 404 for missing event data', async (t) => {
  if (!requireRedis(t)) return;

  await redis.del(availabilityKey);

  const response = await fetch(`${base}/events/${eventId}/availability`);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    error: 'Event availability not found'
  });
});

test('GET availability rejects invalid event IDs', async (t) => {
  if (!requireRedis(t)) return;

  const response = await fetch(`${base}/events/invalid%20id/availability`);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: 'Invalid event ID'
  });
});

test('GET availability rejects invalid Redis counts', async (t) => {
  if (!requireRedis(t)) return;

  await redis.hset(availabilityKey, {
    available: '-5',
    held: '10',
    sold: '25'
  });

  const response = await fetch(`${base}/events/${eventId}/availability`);
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: 'Invalid availability data'
  });
});
