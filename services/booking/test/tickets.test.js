import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TicketService, codeFor, windowAt, CODE_PERIOD_SECONDS } from '../src/tickets.js';
import { tryConnect, seedEvent, cleanup, startStack, reserve, call, DATABASE_URL, REDIS_URL } from './helpers.js';

// #145 rotating ticket codes: a code is an HMAC of the ticket id and a 15-second window, checked at the door.

const SECRET = 'ticket-test-secret';
const DOOR = 'door-test-key';
const T0 = Date.UTC(2026, 11, 7, 18, 0, 0); // a window boundary (divisible by 15 s)
const W0 = windowAt(T0);

/** A TicketService over a fake pool that answers the door lookup with `ticket` (or nothing), and records queries. */
const HOLD = randomUUID();
function offline({ ticket = { ticket_id: '42', event_id: 'evt-1', seat_label: 'GA-42', hold_id: HOLD }, now = T0, doorScannerKey = DOOR } = {}) {
  const queries = [];
  const pool = { query: async (sql, params) => { queries.push(params); return { rows: ticket ? [ticket] : [] }; } };
  return { service: new TicketService({ pool, secret: SECRET, doorScannerKey, now: () => now }), queries };
}
const check = (service, code, doorKey = DOOR) => service.checkIn({ code, doorKey });
const reason = async (service, code) => (await check(service, code)).body.reason ?? 'valid';

test('a code is FG1.<ticketId>.<window>.<16-char mac>, different per ticket, window and secret', () => {
  const code = codeFor(SECRET, '42', W0);
  assert.match(code, new RegExp(`^FG1\\.42\\.${W0}\\.[A-Za-z0-9_-]{16}$`));
  assert.equal(codeFor(SECRET, '42', W0), code, 'deterministic');
  for (const other of [codeFor(SECRET, '43', W0), codeFor(SECRET, '42', W0 + 1), codeFor('another-secret', '42', W0)]) {
    assert.notEqual(other.split('.')[3], code.split('.')[3]);
  }
  assert.equal(windowAt(T0 + CODE_PERIOD_SECONDS * 1000 - 1), W0, 'one window lasts 15 s');
  assert.equal(windowAt(T0 + CODE_PERIOD_SECONDS * 1000), W0 + 1);
});

test('the door accepts a code in its own window and the next one; older ones are expired', async () => {
  const { service } = offline({ now: T0 });
  assert.deepEqual(await check(service, codeFor(SECRET, '42', W0)), {
    status: 200, outcome: 'valid', body: { valid: true, ticketId: '42', eventId: 'evt-1', seatLabel: 'GA-42', holdId: HOLD },
  });
  assert.equal(await reason(service, codeFor(SECRET, '42', W0 - 1)), 'valid', 'issued in the previous window: still scanning');
  assert.equal(await reason(service, codeFor(SECRET, '42', W0 + 1)), 'valid', 'a replica whose clock is a little ahead');
  assert.equal(await reason(service, codeFor(SECRET, '42', W0 - 2)), 'expired', 'a 30-45 s old screenshot');
  assert.equal(await reason(service, codeFor(SECRET, '42', W0 - 5760)), 'expired', 'yesterday');
  assert.equal(await reason(service, codeFor(SECRET, '42', W0 + 2)), 'expired');
});

test('forged, edited and foreign codes are rejected before any database lookup', async () => {
  const { service, queries } = offline();
  const good = codeFor(SECRET, '42', W0);
  const [, , , mac] = good.split('.');
  const flipped = mac.slice(0, -1) + (mac.at(-1) === 'A' ? 'B' : 'A');
  assert.equal(await reason(service, `FG1.42.${W0}.${flipped}`), 'invalid', 'one character changed');
  assert.equal(await reason(service, `FG1.43.${W0}.${mac}`), 'invalid', 'mac moved to another ticket');
  assert.equal(await reason(service, `FG1.42.${W0 - 1}.${mac}`), 'invalid', 'window edited to look fresh');
  assert.equal(await reason(service, codeFor('another-secret', '42', W0)), 'invalid', 'signed with another secret');
  for (const junk of ['hello', 'https://example.com', `FG2.42.${W0}.${mac}`, `FG1.042.${W0}.${mac}`, `FG1.1234567890123456789.${W0}.${mac}`, `${good}x`]) {
    assert.equal(await reason(service, junk), 'malformed', junk);
  }
  assert.equal(queries.length, 0);
});

test('a well-signed code for a ticket that is not sold is not_sold', async () => {
  const { service, queries } = offline({ ticket: null });
  assert.deepEqual((await check(service, codeFor(SECRET, '42', W0))).body, { valid: false, reason: 'not_sold' });
  assert.deepEqual(queries, [['42']]);
});

test('the door check needs DOOR_SCANNER_KEY set and sent; a code is required', async () => {
  const code = codeFor(SECRET, '42', W0);
  const failure = async (promise) => { try { await promise; return 'ok'; } catch (err) { return `${err.status} ${err.code}`; } };
  assert.equal(await failure(check(offline({ doorScannerKey: '' }).service, code)), '503 check_in_disabled');
  const { service } = offline();
  assert.equal(await failure(check(service, code, 'wrong')), '401 invalid_door_key');
  assert.equal(await failure(check(service, code, null)), '401 invalid_door_key');
  for (const bad of [undefined, '', 42, 'x'.repeat(201)]) assert.equal(await failure(check(service, bad)), '400 bad_request', String(bad));
  assert.throws(() => new TicketService({ pool: {}, secret: '' }), /secret/);
});

// --- against Postgres, Redis and a real inventory service ---------------------------------------------------------

let deps;
let stack;
let closed;
before(async () => {
  deps = await tryConnect();
  if (!deps) return;
  stack = startStack(deps, { ticketCodeSecret: SECRET, doorScannerKey: DOOR });
  closed = startStack(deps, { ticketCodeSecret: SECRET }); // no DOOR_SCANNER_KEY
});
after(async () => {
  await stack?.close();
  await closed?.close();
  await deps?.pool.end();
  await deps?.redis.quit();
});

const skipIfDown = (t) => { if (!deps) { t.skip(`Postgres (${DATABASE_URL}) or Redis (${REDIS_URL}) not reachable`); return true; } };
const inventoryPost = (path, body = {}) => call(stack.inventory.base, 'POST', path, { body });
const checkIn = (base, code, doorKey = DOOR) => call(base, 'POST', '/bookings/check-in', { body: { code }, headers: doorKey ? { 'X-Door-Key': doorKey } : {} });

async function hold(ev, name, quantity = 2) {
  const userId = ev.user(name);
  const res = await reserve(stack.booking.base, { eventId: ev.eventId, userId, quantity }, `reserve-${name}`);
  assert.equal(res.status, 201);
  return { userId, holdId: res.body.holdId, ticketIds: res.body.ticketIds };
}

test('the owner of a confirmed booking gets a fresh code per ticket, and the door accepts it', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const { userId, holdId, ticketIds } = await hold(ev, 'alice', 2);
    assert.equal((await inventoryPost(`/inventory/holds/${holdId}/confirm`, { paymentId: 'pay_1' })).status, 200);

    const res = await fetch(`${stack.booking.base}/bookings/${holdId}/tickets`, { headers: { 'X-User-Id': userId } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.deepEqual([body.holdId, body.eventId, body.periodSeconds], [holdId, ev.eventId, 15]);
    assert.deepEqual(body.tickets.map((x) => x.ticketId), ticketIds);
    const now = Date.now();
    const until = Date.parse(body.validUntil);
    assert.ok(until > now - 1000 && until <= now + 15_000, `validUntil ${body.validUntil}`);
    for (const ticket of body.tickets) {
      assert.match(ticket.seatLabel, /^GA-\d+$/);
      const window = Number(ticket.code.split('.')[2]);
      assert.ok(Math.abs(window - windowAt(now)) <= 1);
      assert.equal(ticket.code, codeFor(SECRET, ticket.ticketId, window));

      const door = await checkIn(stack.booking.base, ticket.code);
      assert.deepEqual([door.status, door.body], [200, { valid: true, ticketId: ticket.ticketId, eventId: ev.eventId, seatLabel: ticket.seatLabel, holdId }]);
    }
    const stale = await checkIn(stack.booking.base, codeFor(SECRET, ticketIds[0], windowAt(Date.now()) - 2));
    assert.deepEqual(stale.body, { valid: false, reason: 'expired' });
  } finally { await cleanup(deps, ev); }
});

test('codes only for the signed-in owner, and only once the booking is confirmed', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const { userId, holdId } = await hold(ev, 'alice', 1);
    const get = (id, as) => call(stack.booking.base, 'GET', `/bookings/${id}/tickets`, { userId: as });
    assert.deepEqual([(await get(holdId, userId)).status, (await get(holdId, userId)).body.error], [409, 'booking_not_confirmed'], 'still HELD');
    assert.equal((await get(holdId)).body.error, 'sign_in_required');
    assert.equal((await get(holdId)).status, 401);
    await inventoryPost(`/inventory/holds/${holdId}/confirm`);
    for (const [id, as] of [[holdId, ev.user('mallory')], [randomUUID(), userId], ['nope', userId]]) {
      const res = await get(id, as);
      assert.deepEqual([res.status, res.body.error], [404, 'hold_not_found'], `${id} as ${as}`);
    }
    assert.equal((await get(holdId, userId)).status, 200);
  } finally { await cleanup(deps, ev); }
});

test('a correctly signed code for a released seat is not_sold; the door key is required; no key set means off', async (t) => {
  if (skipIfDown(t)) return;
  const ev = await seedEvent(deps.pool);
  try {
    const { holdId, ticketIds } = await hold(ev, 'bob', 1);
    await inventoryPost(`/inventory/holds/${holdId}/release`, { reason: 'CANCELLED' });
    const code = codeFor(SECRET, ticketIds[0], windowAt(Date.now()));
    assert.deepEqual((await checkIn(stack.booking.base, code)).body, { valid: false, reason: 'not_sold' });

    const noKey = await checkIn(stack.booking.base, code, null);
    assert.deepEqual([noKey.status, noKey.body.error], [401, 'invalid_door_key']);
    const off = await checkIn(closed.booking.base, code);
    assert.deepEqual([off.status, off.body.error], [503, 'check_in_disabled']);

    const metrics = await (await fetch(`${stack.booking.base}/metrics`)).text();
    assert.match(metrics, /booking_requests_total\{action="check_in",outcome="not_sold"[^}]*\} [1-9]/);
  } finally { await cleanup(deps, ev); }
});
