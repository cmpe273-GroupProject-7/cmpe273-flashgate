import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rotatingTicketCode } from '@flashgate/common';
import { TicketService, windowAt } from '../src/tickets.js';
import { tryConnect, seedEvent, cleanup, startStack, reserve, call, DATABASE_URL, REDIS_URL } from './helpers.js';

// #145 after the sale: rotating codes, the door check with single entry, and face-value transfer.

const SECRET = 'ticket-test-secret';
const DOOR = 'door-test-key';
const T0 = Date.UTC(2026, 11, 7, 18, 0, 0); // a window boundary (divisible by 15 s)
const W0 = windowAt(T0);
const HOLD = randomUUID();
const CHECKED_IN = new Date(T0 - 60_000);

/**
 * A TicketService over a fake pool. The door's SELECT gets `ticket` (or nothing); the single-entry UPDATE succeeds
 * unless `taken`, and then the re-read sees `taken`. Records every query's SQL head and params.
 */
function offline({ ticket = {}, taken = null, now = T0, doorScannerKey = DOOR } = {}) {
  const row = ticket && {
    ticket_id: '42', event_id: 'evt-1', seat_label: 'GA-42', hold_id: HOLD, status: 'SOLD', transfers: 0,
    checked_in_at: null, hold_status: 'CONFIRMED', ...ticket,
  };
  const queries = [];
  const pool = {
    query: async (sql, params) => {
      const head = sql.trim().split(/\s+/)[0];
      queries.push([head, params]);
      if (head === 'UPDATE') return { rows: taken ? [] : [{ checked_in_at: new Date(now) }] };
      if (sql.includes('h.status AS hold_status')) return { rows: row ? [row] : [] };
      return { rows: [taken] };
    },
  };
  return { service: new TicketService({ pool, secret: SECRET, doorScannerKey, now: () => now }), queries };
}
const code = (window = W0, generation = 0) => rotatingTicketCode(SECRET, { ticketId: '42', holdId: HOLD, generation }, window);
const check = (service, scanned, doorKey = DOOR) => service.checkIn({ code: scanned, doorKey });
const reason = async (service, scanned) => (await check(service, scanned)).body.reason ?? 'valid';

test('the door accepts a code in its own window and the ones either side, and marks the ticket used', async () => {
  const { service, queries } = offline();
  assert.deepEqual(await check(service, code(W0)), {
    status: 200,
    outcome: 'valid',
    body: { valid: true, ticketId: '42', eventId: 'evt-1', seatLabel: 'GA-42', holdId: HOLD, checkedInAt: new Date(T0).toISOString() },
  });
  assert.deepEqual(queries.map(([head]) => head), ['SELECT', 'UPDATE']);
  assert.deepEqual(queries[1][1], ['42', 0], 'the UPDATE is guarded by the transfer count it checked');
  assert.equal(await reason(service, code(W0 - 1)), 'valid', 'issued in the previous window: still scanning');
  assert.equal(await reason(service, code(W0 + 1)), 'valid', 'a replica whose clock is a little ahead');
});

test('old screenshots are expired without a database lookup', async () => {
  const { service, queries } = offline();
  for (const window of [W0 - 2, W0 - 5760, W0 + 2]) assert.equal(await reason(service, code(window)), 'expired', String(window));
  assert.equal(queries.length, 0);
});

test('forged, edited and foreign codes are invalid; junk is malformed', async () => {
  const { service, queries } = offline();
  const good = code();
  const mac = good.split('.')[3];
  const flipped = mac.slice(0, -1) + (mac.at(-1) === 'A' ? 'B' : 'A');
  assert.equal(await reason(service, `FG1.42.${W0}.${flipped}`), 'invalid', 'one character changed');
  assert.equal(await reason(service, `FG1.42.${W0 - 1}.${mac}`), 'invalid', 'window edited to look fresh');
  assert.equal(await reason(service, rotatingTicketCode('another-secret', { ticketId: '42', holdId: HOLD }, W0)), 'invalid', 'another secret');
  assert.equal(await reason(service, rotatingTicketCode(SECRET, { ticketId: '42', holdId: randomUUID() }, W0)), 'invalid', 'another sale');
  const before = queries.length;
  for (const junk of ['hello', 'https://example.com', `FG2.42.${W0}.${mac}`, `FG1.042.${W0}.${mac}`, `${good}x`]) {
    assert.equal(await reason(service, junk), 'malformed', junk);
  }
  assert.equal(queries.length, before, 'junk never reaches the database');
  assert.equal(await reason(offline({ ticket: null }).service, good), 'invalid', 'no such ticket');
});

test("a code from before a transfer is `transferred`; the new owner's code works", async () => {
  const { service } = offline({ ticket: { transfers: 1 } });
  assert.equal(await reason(service, code(W0, 0)), 'transferred', "the previous owner's app");
  assert.equal(await reason(service, code(W0, 1)), 'valid', "the new owner's app");
  assert.equal(await reason(offline({ ticket: { transfers: 2 } }).service, code(W0, 0)), 'transferred', 'two owners ago');
});

test('single entry: a used ticket is already_used, with when; so is losing the race to another door', async () => {
  const used = await check(offline({ ticket: { checked_in_at: CHECKED_IN } }).service, code());
  assert.deepEqual(used.body, { valid: false, reason: 'already_used', checkedInAt: CHECKED_IN.toISOString() });

  const race = offline({ taken: { transfers: 0, checked_in_at: CHECKED_IN } });
  assert.deepEqual((await check(race.service, code())).body, { valid: false, reason: 'already_used', checkedInAt: CHECKED_IN.toISOString() });
  assert.deepEqual(race.queries.map(([head]) => head), ['SELECT', 'UPDATE', 'SELECT']);
  assert.equal(await reason(offline({ taken: { transfers: 1, checked_in_at: null } }).service, code()), 'transferred', 'transferred meanwhile');
});

test('a well-signed code for a ticket that is not in a confirmed booking is not_sold', async () => {
  assert.equal(await reason(offline({ ticket: { hold_status: 'RELEASED' } }).service, code()), 'not_sold');
  assert.equal(await reason(offline({ ticket: { status: 'HELD', hold_status: 'PAYMENT_PENDING' } }).service, code()), 'not_sold');
  assert.equal(await reason(offline({ ticket: { hold_id: null, status: 'AVAILABLE' } }).service, code()), 'not_sold', 'released seat');
});

test('the door check needs DOOR_SCANNER_KEY set and sent; a code is required', async () => {
  const failure = async (promise) => { try { await promise; return 'ok'; } catch (err) { return `${err.status} ${err.code}`; } };
  assert.equal(await failure(check(offline({ doorScannerKey: '' }).service, code())), '503 check_in_disabled');
  const { service } = offline();
  assert.equal(await failure(check(service, code(), 'wrong')), '401 invalid_door_key');
  assert.equal(await failure(check(service, code(), null)), '401 invalid_door_key');
  for (const bad of [undefined, '', 42, 'x'.repeat(201)]) assert.equal(await failure(check(service, bad)), '400 bad_request', String(bad));
  assert.throws(() => new TicketService({ pool: {}, secret: '' }), /secret/);
});

// --- against Postgres, Redis and a real inventory service ---------------------------------------------------------

let deps;
let stack;
let closed;
let noInventory;
before(async () => {
  deps = await tryConnect();
  if (!deps) return;
  stack = startStack(deps, { ticketCodeSecret: SECRET, doorScannerKey: DOOR });
  closed = startStack(deps, { ticketCodeSecret: SECRET }); // no DOOR_SCANNER_KEY
  noInventory = startStack(deps, { ticketCodeSecret: SECRET, inventoryUrl: 'http://127.0.0.1:9' });
});
after(async () => {
  await stack?.close();
  await closed?.close();
  await noInventory?.close();
  await deps?.pool.end();
  await deps?.redis.quit();
});

const skipIfDown = (t) => { if (!deps) { t.skip(`Postgres (${DATABASE_URL}) or Redis (${REDIS_URL}) not reachable`); return true; } };
const inventoryPost = (path, body = {}) => call(stack.inventory.base, 'POST', path, { body });
const checkIn = (base, scanned, doorKey = DOOR) => call(base, 'POST', '/bookings/check-in', { body: { code: scanned }, headers: doorKey ? { 'X-Door-Key': doorKey } : {} });
const holdTickets = (holdId, userId) => call(stack.booking.base, 'GET', `/bookings/${holdId}/tickets`, { userId });
const myTickets = (userId, base = stack.booking.base) => call(base, 'GET', '/tickets', { userId });
const give = (ticketId, userId, toUserId, extra = {}, base = stack.booking.base) =>
  call(base, 'POST', `/tickets/${ticketId}/transfer`, { userId, body: { toUserId, ...extra } });

async function hold(ev, name, quantity = 2, { confirm = true } = {}) {
  const userId = ev.user(name);
  const res = await reserve(stack.booking.base, { eventId: ev.eventId, userId, quantity }, `reserve-${name}`);
  assert.equal(res.status, 201);
  if (confirm) assert.equal((await inventoryPost(`/inventory/holds/${res.body.holdId}/confirm`, { paymentId: 'pay_1' })).status, 200);
  return { userId, holdId: res.body.holdId, ticketIds: res.body.ticketIds };
}

async function withEvent(fn) {
  const ev = await seedEvent(deps.pool);
  try {
    await fn(ev);
  } finally {
    await deps.pool.query('DELETE FROM ticket_transfers WHERE ticket_id IN (SELECT id FROM tickets WHERE event_id = $1)', [ev.eventId]);
    await cleanup(deps, ev);
  }
}

test('the owner gets a fresh code per ticket; the first scan gets in, every later one is already_used', async (t) => {
  if (skipIfDown(t)) return;
  await withEvent(async (ev) => {
    const { userId, holdId, ticketIds } = await hold(ev, 'alice', 2);
    const res = await fetch(`${stack.booking.base}/bookings/${holdId}/tickets`, { headers: { 'X-User-Id': userId } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.deepEqual([body.holdId, body.eventId, body.periodSeconds, body.transferred], [holdId, ev.eventId, 15, []]);
    assert.deepEqual(body.tickets.map((x) => x.ticketId), ticketIds);
    const now = Date.now();
    const until = Date.parse(body.validUntil);
    assert.ok(until > now - 1000 && until <= now + 15_000, `validUntil ${body.validUntil}`);

    for (const ticket of body.tickets) {
      assert.match(ticket.seatLabel, /^GA-\d+$/);
      assert.deepEqual([ticket.transfersLeft, ticket.checkedInAt], [2, null]);
      const window = Number(ticket.code.split('.')[2]);
      assert.ok(Math.abs(window - windowAt(now)) <= 1);
      assert.equal(ticket.code, rotatingTicketCode(SECRET, { ticketId: ticket.ticketId, holdId, generation: 0 }, window));

      const door = await checkIn(stack.booking.base, ticket.code);
      assert.equal(door.status, 200);
      const { checkedInAt, ...rest } = door.body;
      assert.deepEqual(rest, { valid: true, ticketId: ticket.ticketId, eventId: ev.eventId, seatLabel: ticket.seatLabel, holdId });
      const again = await checkIn(stack.booking.base, ticket.code);
      assert.deepEqual(again.body, { valid: false, reason: 'already_used', checkedInAt }, 'the same code twice');
      const fresh = rotatingTicketCode(SECRET, { ticketId: ticket.ticketId, holdId, generation: 0 }, windowAt(Date.now()) + 1);
      assert.deepEqual((await checkIn(stack.booking.base, fresh)).body, { valid: false, reason: 'already_used', checkedInAt }, 'a newer code for the same ticket');
    }
    const after = (await holdTickets(holdId, userId)).body.tickets[0];
    assert.ok(after.checkedInAt, 'the app sees the ticket was used');
    assert.equal(after.transfersLeft, 0, 'a used ticket cannot be transferred');
    const stale = await checkIn(stack.booking.base, rotatingTicketCode(SECRET, { ticketId: ticketIds[0], holdId }, windowAt(Date.now()) - 2));
    assert.deepEqual(stale.body, { valid: false, reason: 'expired' });
  });
});

test('a shared screenshot scanned at several doors at the same moment lets exactly one person in', async (t) => {
  if (skipIfDown(t)) return;
  await withEvent(async (ev) => {
    const { holdId, ticketIds: [id] } = await hold(ev, 'alice', 1);
    const copy = rotatingTicketCode(SECRET, { ticketId: id, holdId, generation: 0 }, windowAt(Date.now()));
    const scans = await Promise.all(Array.from({ length: 6 }, () => checkIn(stack.booking.base, copy)));
    assert.deepEqual(scans.map((s) => s.body.valid).sort(), [false, false, false, false, false, true]);
    assert.ok(scans.filter((s) => !s.body.valid).every((s) => s.body.reason === 'already_used'));
  });
});

test('codes only for the signed-in buyer, and only once the booking is confirmed', async (t) => {
  if (skipIfDown(t)) return;
  await withEvent(async (ev) => {
    const { userId, holdId } = await hold(ev, 'alice', 1, { confirm: false });
    assert.deepEqual([(await holdTickets(holdId, userId)).status, (await holdTickets(holdId, userId)).body.error], [409, 'booking_not_confirmed'], 'still HELD');
    assert.deepEqual([(await holdTickets(holdId)).status, (await holdTickets(holdId)).body.error], [401, 'sign_in_required']);
    assert.deepEqual([(await myTickets()).status, (await myTickets()).body.error], [401, 'sign_in_required']);
    assert.deepEqual((await myTickets(userId)).body.tickets, [], 'nothing confirmed yet');
    await inventoryPost(`/inventory/holds/${holdId}/confirm`);
    for (const [id, as] of [[holdId, ev.user('mallory')], [randomUUID(), userId], ['nope', userId]]) {
      const res = await holdTickets(id, as);
      assert.deepEqual([res.status, res.body.error], [404, 'hold_not_found'], `${id} as ${as}`);
    }
    assert.equal((await holdTickets(holdId, userId)).status, 200);
  });
});

test('a face-value transfer moves the ticket: the old codes stop, the new owner sees it and gets in', async (t) => {
  if (skipIfDown(t)) return;
  await withEvent(async (ev) => {
    const { userId: alice, holdId, ticketIds: [kept, given] } = await hold(ev, 'alice', 2);
    const bob = ev.user('bob');
    const before = (await holdTickets(holdId, alice)).body.tickets.find((x) => x.ticketId === given);

    const res = await give(given, alice, bob, { priceCents: 5000 });
    assert.equal(res.status, 200);
    assert.deepEqual([res.body.ticketId, res.body.ownerId, res.body.transfers, res.body.transfersLeft, res.body.priceCents], [given, bob, 1, 1, 5000]);

    const old = await checkIn(stack.booking.base, before.code);
    assert.deepEqual(old.body, { valid: false, reason: 'transferred' }, "alice's open app stops working at once");
    const aliceView = (await holdTickets(holdId, alice)).body;
    assert.deepEqual(aliceView.tickets.map((x) => x.ticketId), [kept]);
    assert.deepEqual(aliceView.transferred.map((x) => x.ticketId), [given]);
    assert.deepEqual((await myTickets(alice)).body.tickets.map((x) => [x.ticketId, x.received]), [[kept, false]]);

    const mine = (await myTickets(bob)).body;
    assert.deepEqual(mine.tickets.map((x) => [x.ticketId, x.received, x.holdId, x.eventId, x.eventName, x.transfersLeft]),
      [[given, true, holdId, ev.eventId, 'Test event', 1]]);
    assert.deepEqual((await holdTickets(holdId, bob)).body.error, 'hold_not_found', 'bob is not the buyer');
    const door = await checkIn(stack.booking.base, mine.tickets[0].code);
    assert.deepEqual([door.body.valid, door.body.ticketId], [true, given]);

    const markup = await give(kept, alice, bob, { priceCents: 5001 });
    assert.deepEqual([markup.status, markup.body.error], [422, 'above_face_value']);
    const notHers = await give(given, alice, ev.user('carol'));
    assert.deepEqual([notHers.status, notHers.body.error], [404, 'ticket_not_found']);
    const used = await give(given, bob, ev.user('carol'));
    assert.deepEqual([used.status, used.body.error], [409, 'ticket_already_used']);
  });
});

test('transfer needs a signed-in user and a reachable inventory', async (t) => {
  if (skipIfDown(t)) return;
  await withEvent(async (ev) => {
    const { userId, ticketIds: [id] } = await hold(ev, 'alice', 1);
    const anonymous = await give(id, undefined, ev.user('bob'));
    assert.deepEqual([anonymous.status, anonymous.body.error], [401, 'sign_in_required']);
    const junk = await give('abc', userId, ev.user('bob'));
    assert.deepEqual([junk.status, junk.body.error], [404, 'ticket_not_found']);
    const down = await give(id, userId, ev.user('bob'), {}, noInventory.booking.base);
    assert.deepEqual([down.status, down.body.error], [503, 'inventory_unavailable']);
    assert.equal((await myTickets(userId)).body.tickets.length, 1, 'nothing moved');
  });
});

test('a correctly signed code for a released seat is not_sold; the door key is required; no key set means off', async (t) => {
  if (skipIfDown(t)) return;
  await withEvent(async (ev) => {
    const { holdId, ticketIds } = await hold(ev, 'bob', 1, { confirm: false });
    await inventoryPost(`/inventory/holds/${holdId}/release`, { reason: 'CANCELLED' });
    const released = rotatingTicketCode(SECRET, { ticketId: ticketIds[0], holdId }, windowAt(Date.now()));
    assert.deepEqual((await checkIn(stack.booking.base, released)).body, { valid: false, reason: 'not_sold' });

    const noKey = await checkIn(stack.booking.base, released, null);
    assert.deepEqual([noKey.status, noKey.body.error], [401, 'invalid_door_key']);
    const off = await checkIn(closed.booking.base, released);
    assert.deepEqual([off.status, off.body.error], [503, 'check_in_disabled']);

    const metrics = await (await fetch(`${stack.booking.base}/metrics`)).text();
    assert.match(metrics, /booking_requests_total\{action="check_in",outcome="not_sold"[^}]*\} [1-9]/);
  });
});
