import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Redis } from 'ioredis';
import { applyBookingEvent } from '../src/projector.js';
import { initializeReadModel } from '../src/bootstrap.js';

const redis = new Redis(
  process.env.REDIS_URL || 'redis://127.0.0.1:6381',
  { lazyConnect: true, maxRetriesPerRequest: 1 }
);

const eventId = `u4-test-${randomUUID()}`;
const availabilityKey = `{evt:${eventId}}:avail`;

// Stands in for Postgres: the seat counts the database holds right now.
let truth = { available: 10, held: 0, sold: 0 };
const count = async (_pool, id) => {
  assert.equal(id, eventId, 'counts the event named in the payload');
  return { ...truth };
};

function makeEvent(type, ticketIds = ['ticket-1']) {
  return {
    eventId: randomUUID(),
    type,
    payload: { eventId, ticketIds },
  };
}

async function counts() {
  const values = await redis.hgetall(availabilityKey);

  return {
    available: Number(values.available),
    held: Number(values.held),
    sold: Number(values.sold),
  };
}

before(async () => {
  await redis.connect();
});

after(async () => {
  await redis.del(availabilityKey);
  redis.disconnect();
});

test('an event writes the true counts for its concert', async () => {
  truth = { available: 9, held: 1, sold: 0 };
  assert.equal(await applyBookingEvent(redis, makeEvent('booking-created'), { count }), 'applied');
  assert.deepEqual(await counts(), truth);
});

test('order does not matter: booking-confirmed before booking-created still ends at the truth', async () => {
  truth = { available: 8, held: 0, sold: 2 };
  await applyBookingEvent(redis, makeEvent('booking-confirmed'), { count });
  await applyBookingEvent(redis, makeEvent('booking-created'), { count });
  assert.deepEqual(await counts(), truth, 'a +1/-1 projection would have gone negative here');
});

test('the same event twice (redelivery, replay from the start of the topic) changes nothing', async () => {
  truth = { available: 7, held: 1, sold: 2 };
  const event = makeEvent('booking-created');
  await applyBookingEvent(redis, event, { count });
  await applyBookingEvent(redis, event, { count });
  assert.deepEqual(await counts(), truth);
});

test('drift heals: wrong numbers in Redis are replaced by the next event', async () => {
  await redis.hset(availabilityKey, 'available', 0, 'held', 0, 'sold', 500);
  truth = { available: 71, held: 0, sold: 429 };
  await applyBookingEvent(redis, makeEvent('inventory-released'), { count });
  assert.deepEqual(await counts(), truth);
});

test('per-section counts are written in the same HSET as the totals (#134)', async () => {
  const sections = [
    { id: `${eventId}:floor`, name: 'Floor', tier: 'Floor', priceCents: 12000, mapShapeId: 'floor', viewImage: null, available: 3, held: 1, sold: 6 },
  ];
  truth = { available: 3, held: 1, sold: 6, sections };
  await applyBookingEvent(redis, makeEvent('booking-confirmed'), { count });
  assert.deepEqual(await counts(), { available: 3, held: 1, sold: 6 });
  assert.deepEqual(JSON.parse(await redis.hget(availabilityKey, 'sections')), sections);

  truth = { available: 3, held: 1, sold: 6 };
  await applyBookingEvent(redis, makeEvent('booking-created'), { count });
  assert.equal(await redis.hget(availabilityKey, 'sections'), '[]', 'no sections overwrites old ones with []');
});

test('invalid event payload is rejected', async () => {
  await assert.rejects(
    applyBookingEvent(redis, {
      eventId: randomUUID(),
      type: 'booking-created',
      payload: {
        eventId,
        ticketIds: [],
      },
    }, { count }),
    /Invalid projector event payload/
  );
});

test('unknown event type is rejected', async () => {
  await assert.rejects(
    applyBookingEvent(redis, makeEvent('unknown-event'), { count }),
    /Unsupported event type/
  );
});

test('start-up overwrites stale counts from Postgres (it no longer keeps old values)', async () => {
  await redis.hset(availabilityKey, 'available', 0, 'held', 0, 'sold', 500);
  const pool = {
    query: async () => ({
      rows: [{ id: eventId, name: 'Test', venue: 'Hall', starts_at: new Date(), price_cents: 1000 }],
    }),
  };
  truth = { available: 71, held: 0, sold: 429 };
  const listBefore = await redis.get('events:list');
  try {
    assert.equal(await initializeReadModel(pool, redis, { count }), 1);
    assert.deepEqual(await counts(), { available: 71, held: 0, sold: 429 });
  } finally {
    // events:list is shared with the running stack; put back what was there.
    if (listBefore) await redis.set('events:list', listBefore); else await redis.del('events:list');
  }
});
