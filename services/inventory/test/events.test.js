import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { parseNewEvent, slugId, MAX_SEATS } from '../src/events.js';
import { tryConnect, cleanup, listen, post, closeAgent, ticketCounts, DATABASE_URL } from './helpers.js';

let pool;
let server;
before(async () => {
  pool = await tryConnect();
  if (pool) server = listen(buildApp({ pool }).app);
});
after(async () => {
  closeAgent();
  await server?.close();
  await pool?.end();
});

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };
const future = () => new Date(Date.now() + 86_400_000).toISOString();
const valid = (over = {}) => ({ name: 'Admin Show', venue: 'SAP Center', startsAt: future(), priceCents: 9000, seats: 25, ...over });

test('slugId makes a valid event id from the name', () => {
  assert.equal(slugId('Taylor Swift Live!'), 'evt-taylor-swift-live');
  assert.equal(slugId('***'), 'evt-event');
});

test('parseNewEvent rejects bad input with the field name', () => {
  const cases = [
    [{ name: '' }, /^name/], [{ venue: ' ' }, /^venue/], [{ startsAt: 'tomorrow-ish' }, /^startsAt/],
    [{ startsAt: new Date(Date.now() - 1000).toISOString() }, /future/], [{ priceCents: -1 }, /^priceCents/],
    [{ priceCents: 10.5 }, /^priceCents/], [{ seats: 0 }, /^seats/], [{ seats: MAX_SEATS + 1 }, /^seats/],
    [{ seats: '10' }, /^seats/], [{ id: 'bad id{x}' }, /^id/],
  ];
  for (const [over, message] of cases) {
    assert.throws(() => parseNewEvent(valid(over)), (err) => err.status === 400 && message.test(err.message), JSON.stringify(over));
  }
});

test('POST /inventory/events saves the event and its seats, 409 on a repeated id', async (t) => {
  if (skipIfNoPg(t)) return;
  const id = `evt-test-admin-${randomBytes(4).toString('hex')}`;
  try {
    const created = await post(server.base, '/inventory/events', valid({ id }));
    assert.equal(created.status, 201);
    assert.equal(created.body.id, id);
    assert.equal(created.body.seats, 25);
    assert.deepEqual(await ticketCounts(pool, id), { AVAILABLE: 25, HELD: 0, SOLD: 0 });
    const { rows } = await pool.query('SELECT name, venue, price_cents FROM events WHERE id = $1', [id]);
    assert.deepEqual(rows[0], { name: 'Admin Show', venue: 'SAP Center', price_cents: 9000 });

    const again = await post(server.base, '/inventory/events', valid({ id, seats: 3 }));
    assert.deepEqual([again.status, again.body.error], [409, 'event_exists']);
    assert.deepEqual(await ticketCounts(pool, id), { AVAILABLE: 25, HELD: 0, SOLD: 0 }, 'nothing added by the 409');

    const bad = await post(server.base, '/inventory/events', valid({ seats: 0 }));
    assert.deepEqual([bad.status, bad.body.error], [400, 'bad_request']);
  } finally {
    await cleanup(pool, id);
  }
});
