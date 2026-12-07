import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tryConnect, seedEvent, cleanup, startStack, reserve, pay, call, DATABASE_URL, REDIS_URL } from './helpers.js';

let deps;
let stack;
before(async () => {
  deps = await tryConnect();
  if (deps) stack = startStack(deps);
});
after(async () => {
  await stack?.close();
  await deps?.pool.end();
  await deps?.redis.quit();
});

const skipIfDown = (t) => { if (!deps) { t.skip(`Postgres (${DATABASE_URL}) or Redis (${REDIS_URL}) not reachable`); return true; } };
const list = (userId, query = '') => call(stack.booking.base, 'GET', `/bookings${query}`, { userId });

test('GET /bookings lists only the X-User-Id user, newest first, with event, seats, status and amount (#168)', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool, { tickets: 10, priceCents: 2500 });
  try {
    const alice = ev.user('alice');
    const { body: first } = await reserve(stack.booking.base, { eventId: ev.eventId, userId: alice, quantity: 2 }, 'l-1');
    await pay(stack.booking.base, first.holdId, { paymentMethod: 'tok_visa' }, 'l-pay');
    // created_at is now() per transaction; make the order unambiguous.
    await deps.pool.query(`UPDATE holds SET created_at = now() - interval '1 minute' WHERE id = $1`, [first.holdId]);
    const { body: second } = await reserve(stack.booking.base, { eventId: ev.eventId, userId: alice, quantity: 1 }, 'l-2');
    await reserve(stack.booking.base, { eventId: ev.eventId, userId: ev.user('bob'), quantity: 1 }, 'l-3');

    const res = await list(alice);
    assert.equal(res.status, 200);
    const { bookings } = res.body;
    assert.deepEqual(bookings.map((b) => [b.holdId, b.status, b.quantity, b.amountCents]), [
      [second.holdId, 'HELD', 1, 2500],
      [first.holdId, 'PAYMENT_PENDING', 2, 5000],
    ]);
    const [latest] = bookings;
    assert.deepEqual(latest.event, { id: ev.eventId, name: 'Test event', venue: 'Test venue', startsAt: latest.event.startsAt });
    assert.ok(!Number.isNaN(Date.parse(latest.event.startsAt)));
    assert.equal(latest.tickets.length, 1);
    assert.match(latest.tickets[0].seat, /^GA-\d+$/);
    assert.equal(latest.tickets[0].section, null);

    assert.deepEqual((await list(alice, '?limit=1')).body.bookings.map((b) => b.holdId), [second.holdId]);
    assert.deepEqual((await list(ev.user('carol'))).body, { bookings: [] });
  } finally { await cleanup(deps, ev); }
});

test('a released hold keeps its seats and amount in the list; no user or a bad limit is refused', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool, { tickets: 5, priceCents: 1000 });
  try {
    const alice = ev.user('alice');
    const { body: { holdId } } = await reserve(stack.booking.base, { eventId: ev.eventId, userId: alice, quantity: 3 }, 'r-1');
    // What inventory does on release: the tickets go back to the pool and forget the hold.
    await deps.pool.query(`UPDATE tickets SET status = 'AVAILABLE', hold_id = NULL WHERE hold_id = $1`, [holdId]);
    await deps.pool.query(`UPDATE holds SET status = 'RELEASED' WHERE id = $1`, [holdId]);

    const [booking] = (await list(alice)).body.bookings;
    assert.equal(booking.status, 'RELEASED');
    assert.equal(booking.quantity, 3);
    assert.equal(booking.amountCents, 3000);
    assert.ok(booking.tickets.every((ticket) => /^GA-\d+$/.test(ticket.seat)));

    const anonymous = await list(undefined);
    assert.deepEqual([anonymous.status, anonymous.body.error], [401, 'sign_in_required']);
    for (const limit of ['0', '101', 'x']) {
      const res = await list(alice, `?limit=${limit}`);
      assert.deepEqual([res.status, res.body.error], [400, 'bad_request'], limit);
    }
  } finally { await cleanup(deps, ev); }
});
