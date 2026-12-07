import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { tryConnect, seedEvent, cleanup, listen, post, closeAgent, DATABASE_URL } from './helpers.js';

// #145 face-value transfer: the owner of a sold ticket gives it to another user, with an audit row and a limit.

let pool;
let server;
before(async () => {
  pool = await tryConnect();
  if (pool) server = listen(buildApp({ pool, transferLimit: 2 }).app);
});
after(async () => {
  closeAgent();
  await server?.close();
  await pool?.end();
});

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };
const transfer = (ticketId, body) => post(server.base, `/inventory/tickets/${ticketId}/transfer`, body);

/** A CONFIRMED booking of `quantity` seats for `userId`; returns its ticket ids. */
async function sold(eventId, userId, quantity = 1, { confirm = true } = {}) {
  const holdId = randomUUID();
  const held = await post(server.base, '/inventory/holds', { eventId, userId, quantity, holdId });
  assert.equal(held.status, 201);
  if (confirm) assert.equal((await post(server.base, `/inventory/holds/${holdId}/confirm`, { paymentId: 'pay_1' })).status, 200);
  return { holdId, ticketIds: held.body.ticketIds };
}

async function withEvent(fn) {
  const eventId = await seedEvent(pool, 5);
  try {
    await fn(eventId);
  } finally {
    await pool.query('DELETE FROM ticket_transfers WHERE ticket_id IN (SELECT id FROM tickets WHERE event_id = $1)', [eventId]);
    await cleanup(pool, eventId);
  }
}

const ticketRow = async (id) => (await pool.query('SELECT owner_id, transfers, checked_in_at FROM tickets WHERE id = $1', [id])).rows[0];

test('a transfer moves the ticket, writes one audit row, and a retry answers the same', async (t) => {
  if (skipIfNoPg(t)) return;
  await withEvent(async (eventId) => {
    const { holdId, ticketIds: [id] } = await sold(eventId, 'alice');
    const first = await transfer(id, { fromUserId: 'alice', toUserId: 'bob' });
    assert.equal(first.status, 200);
    const { transferId, transferredAt, ...rest } = first.body;
    assert.match(transferId, /^\d+$/);
    assert.ok(Math.abs(Date.parse(transferredAt) - Date.now()) < 60_000);
    assert.deepEqual(rest, {
      ticketId: id, holdId, eventId, seatLabel: rest.seatLabel, ownerId: 'bob',
      transfers: 1, transfersLeft: 1, faceValueCents: 5000, priceCents: 0,
    });
    assert.deepEqual(await ticketRow(id), { owner_id: 'bob', transfers: 1, checked_in_at: null });

    const retry = await transfer(id, { fromUserId: 'alice', toUserId: 'bob' });
    assert.deepEqual([retry.status, retry.body], [200, first.body], 'a lost response can be retried');

    const { rows } = await pool.query('SELECT from_user_id, to_user_id, face_value_cents, price_cents FROM ticket_transfers WHERE ticket_id = $1', [id]);
    assert.deepEqual(rows, [{ from_user_id: 'alice', to_user_id: 'bob', face_value_cents: 5000, price_cents: 0 }]);

    const again = await transfer(id, { fromUserId: 'alice', toUserId: 'carol' });
    assert.deepEqual([again.status, again.body.error], [404, 'ticket_not_found'], 'alice no longer holds it');
  });
});

test('each ticket can change hands at most transferLimit times', async (t) => {
  if (skipIfNoPg(t)) return;
  await withEvent(async (eventId) => {
    const { ticketIds: [id] } = await sold(eventId, 'alice');
    assert.equal((await transfer(id, { fromUserId: 'alice', toUserId: 'bob' })).status, 200);
    const second = await transfer(id, { fromUserId: 'bob', toUserId: 'carol', priceCents: 2500 });
    assert.deepEqual([second.status, second.body.transfers, second.body.transfersLeft, second.body.priceCents], [200, 2, 0, 2500]);
    const third = await transfer(id, { fromUserId: 'carol', toUserId: 'dave' });
    assert.deepEqual([third.status, third.body.error], [409, 'transfer_limit_reached']);
    assert.deepEqual(await ticketRow(id), { owner_id: 'carol', transfers: 2, checked_in_at: null });
  });
});

test('never above face value; bad input is 400; giving it to yourself is 422', async (t) => {
  if (skipIfNoPg(t)) return;
  await withEvent(async (eventId) => {
    const { ticketIds: [id] } = await sold(eventId, 'alice');
    const markup = await transfer(id, { fromUserId: 'alice', toUserId: 'bob', priceCents: 5001 });
    assert.deepEqual([markup.status, markup.body.error], [422, 'above_face_value']);
    for (const body of [
      { fromUserId: 'alice', toUserId: 'bob', priceCents: -1 },
      { fromUserId: 'alice', toUserId: 'bob', priceCents: 10.5 },
      { fromUserId: 'alice', toUserId: 'bob', priceCents: '100' },
      { toUserId: 'bob' },
      { fromUserId: 'alice' },
      { fromUserId: 'alice', toUserId: 'not an id!' },
    ]) {
      const res = await transfer(id, body);
      assert.deepEqual([res.status, res.body.error], [400, 'bad_request'], JSON.stringify(body));
    }
    const self = await transfer(id, { fromUserId: 'alice', toUserId: 'alice' });
    assert.deepEqual([self.status, self.body.error], [422, 'same_owner']);
    for (const missing of ['999999999999', 'abc', '0']) {
      const res = await transfer(missing, { fromUserId: 'alice', toUserId: 'bob' });
      assert.deepEqual([res.status, res.body.error], [404, 'ticket_not_found'], missing);
    }
    const atFace = await transfer(id, { fromUserId: 'alice', toUserId: 'bob', priceCents: 5000 });
    assert.deepEqual([atFace.status, atFace.body.priceCents], [200, 5000], 'face value itself is fine');
  });
});

test('only a sold, unused ticket in a confirmed booking can move', async (t) => {
  if (skipIfNoPg(t)) return;
  await withEvent(async (eventId) => {
    const { ticketIds: [held] } = await sold(eventId, 'alice', 1, { confirm: false });
    const notYet = await transfer(held, { fromUserId: 'alice', toUserId: 'bob' });
    assert.deepEqual([notYet.status, notYet.body.error], [409, 'ticket_not_transferable']);

    const { ticketIds: [used] } = await sold(eventId, 'alice');
    await pool.query('UPDATE tickets SET checked_in_at = now() WHERE id = $1', [used]);
    const scanned = await transfer(used, { fromUserId: 'alice', toUserId: 'bob' });
    assert.deepEqual([scanned.status, scanned.body.error], [409, 'ticket_already_used']);

    const { ticketIds: [other] } = await sold(eventId, 'mallory');
    const stolen = await transfer(other, { fromUserId: 'alice', toUserId: 'bob' });
    assert.deepEqual([stolen.status, stolen.body.error], [404, 'ticket_not_found'], "someone else's ticket looks missing");
  });
});

test('two transfers of one ticket at once: exactly one wins', async (t) => {
  if (skipIfNoPg(t)) return;
  await withEvent(async (eventId) => {
    const { ticketIds: [id] } = await sold(eventId, 'alice');
    const results = await Promise.all(['bob', 'carol', 'dave', 'erin'].map((to) => transfer(id, { fromUserId: 'alice', toUserId: to })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 404, 404, 404]);
    const winner = results.find((r) => r.status === 200).body.ownerId;
    assert.deepEqual(await ticketRow(id), { owner_id: winner, transfers: 1, checked_in_at: null });
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM ticket_transfers WHERE ticket_id = $1', [id]);
    assert.equal(rows[0].n, 1);

    const metrics = await (await fetch(`${server.base}/metrics`)).text();
    assert.match(metrics, /inventory_ticket_transfers_total\{outcome="transferred"[^}]*\} [1-9]/);
    assert.match(metrics, /inventory_ticket_transfers_total\{outcome="ticket_not_found"[^}]*\} [1-9]/);
  });
});
