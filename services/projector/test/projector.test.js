import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Redis } from 'ioredis';
import { applyBookingEvent } from '../src/projector.js';

const redis = new Redis(
  process.env.REDIS_URL || 'redis://127.0.0.1:6381',
  { lazyConnect: true, maxRetriesPerRequest: 1 }
);

const eventId = `u4-test-${randomUUID()}`;
const tag = `{evt:${eventId}}`;
const availabilityKey = `${tag}:avail`;
const processedKey = `${tag}:projector:processed`;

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
  await redis.hset(
    availabilityKey,
    'available', 10,
    'held', 0,
    'sold', 0
  );
});

after(async () => {
  await redis.del(availabilityKey, processedKey);
  redis.disconnect();
});

test('booking-created moves available tickets to held', async () => {
  const result = await applyBookingEvent(
    redis,
    makeEvent('booking-created')
  );

  assert.equal(result, 'applied');
  assert.deepEqual(await counts(), {
    available: 9,
    held: 1,
    sold: 0,
  });
});

test('booking-confirmed moves held tickets to sold', async () => {
  const result = await applyBookingEvent(
    redis,
    makeEvent('booking-confirmed')
  );

  assert.equal(result, 'applied');
  assert.deepEqual(await counts(), {
    available: 9,
    held: 0,
    sold: 1,
  });
});

test('duplicate Kafka event is ignored', async () => {
  const event = makeEvent('booking-created');

  assert.equal(await applyBookingEvent(redis, event), 'applied');
  assert.equal(await applyBookingEvent(redis, event), 'duplicate');

  assert.deepEqual(await counts(), {
    available: 8,
    held: 1,
    sold: 1,
  });
});

test('inventory-released returns held tickets to available', async () => {
  const result = await applyBookingEvent(
    redis,
    makeEvent('inventory-released')
  );

  assert.equal(result, 'applied');
  assert.deepEqual(await counts(), {
    available: 9,
    held: 0,
    sold: 1,
  });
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
    }),
    /Invalid projector event payload/
  );
});

test('unknown event type is rejected', async () => {
  await assert.rejects(
    applyBookingEvent(redis, makeEvent('unknown-event')),
    /Unsupported event type/
  );
});
