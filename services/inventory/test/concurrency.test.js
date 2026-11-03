import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPool } from '@flashgate/common';
import { buildApp } from '../src/app.js';
import { tryConnect, seedEvent, cleanup, ticketCounts, listen, post, closeAgent, DATABASE_URL } from './helpers.js';

// The M1 exit criterion (docs/PLAN.md): 1000 parallel holds on 500 tickets -> exactly 500 succeed.
// Four app instances, each with its own pool, stand in for four inventory replicas sharing one database.

const REPLICAS = 4;

let pool;
let replicas = [];
before(async () => {
  pool = await tryConnect({ max: 2 });
  if (!pool) return;
  replicas = Array.from({ length: REPLICAS }, () => {
    const replicaPool = createPool({ connectionString: DATABASE_URL, max: 8 });
    return { pool: replicaPool, ...listen(buildApp({ pool: replicaPool }).app) };
  });
});
after(async () => {
  closeAgent();
  for (const r of replicas) {
    await r.close();
    await r.pool.end();
  }
  await pool?.end();
});

const skipIfNoPg = (t) => { if (!pool) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };
const tally = (results) => results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});

test('1000 parallel holds on 500 tickets across 4 replicas: exactly 500 succeed, no ticket twice', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 500);
  try {
    const results = await Promise.all(Array.from({ length: 1000 }, (_, i) =>
      post(replicas[i % REPLICAS].base, '/inventory/holds', {
        eventId, userId: `user-${i}`, quantity: 1, holdId: randomUUID(),
      })));

    assert.deepEqual(tally(results), { 201: 500, 409: 500 });
    assert.ok(results.filter((r) => r.status === 409).every((r) => r.body.error === 'sold_out'));

    const won = results.filter((r) => r.status === 201).flatMap((r) => r.body.ticketIds);
    assert.equal(won.length, 500);
    assert.equal(new Set(won).size, 500, 'a ticket was handed to two holds');

    // The database agrees: every ticket HELD exactly once, one ticket per hold, no stray hold rows.
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 0, HELD: 500, SOLD: 0 });
    const { rows: [db] } = await pool.query(
      `SELECT (SELECT count(*)::int FROM holds WHERE event_id = $1) AS holds,
              (SELECT count(DISTINCT hold_id)::int FROM tickets WHERE event_id = $1) AS holds_with_tickets`,
      [eventId],
    );
    assert.deepEqual(db, { holds: 500, holds_with_tickets: 500 });
  } finally {
    await cleanup(pool, eventId);
  }
});

test('mixed quantities under contention: holds are all-or-nothing and never exceed capacity', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 500);
  try {
    const requests = Array.from({ length: 400 }, (_, i) => ({
      eventId, userId: `user-${i}`, quantity: (i % 4) + 1, holdId: randomUUID(),
    }));
    const results = await Promise.all(requests.map((body, i) => post(replicas[i % REPLICAS].base, '/inventory/holds', body)));

    let held = 0;
    results.forEach((r, i) => {
      assert.ok(r.status === 201 || (r.status === 409 && r.body.error === 'sold_out'), JSON.stringify(r));
      if (r.status === 201) {
        assert.equal(r.body.ticketIds.length, requests[i].quantity, 'partial hold');
        held += requests[i].quantity;
      }
    });
    // 400 requests ask for 1000 tickets in total; at most 500 exist.
    const counts = await ticketCounts(pool, eventId);
    assert.equal(counts.HELD, held);
    assert.ok(held <= 500);
    assert.equal(counts.AVAILABLE + counts.HELD, 500);
    const { rows } = await pool.query(
      `SELECT h.id, count(t.id)::int AS n FROM holds h LEFT JOIN tickets t ON t.hold_id = h.id
       WHERE h.event_id = $1 GROUP BY h.id`,
      [eventId],
    );
    assert.equal(rows.length, results.filter((r) => r.status === 201).length, 'rolled-back holds left rows behind');
  } finally {
    await cleanup(pool, eventId);
  }
});

test('confirm racing release on the same hold: exactly one wins, tickets end SOLD or AVAILABLE, never mixed', async (t) => {
  if (skipIfNoPg(t)) return;
  const eventId = await seedEvent(pool, 200);
  try {
    const holds = await Promise.all(Array.from({ length: 100 }, (_, i) =>
      post(replicas[i % REPLICAS].base, '/inventory/holds', { eventId, userId: `user-${i}`, quantity: 2, holdId: randomUUID() })));
    assert.ok(holds.every((h) => h.status === 201));

    const races = await Promise.all(holds.map(async ({ body: { holdId } }, i) => {
      const [confirm, release] = await Promise.all([
        post(replicas[i % REPLICAS].base, `/inventory/holds/${holdId}/confirm`),
        post(replicas[(i + 1) % REPLICAS].base, `/inventory/holds/${holdId}/release`, { reason: 'PAYMENT_FAILED' }),
      ]);
      return { holdId, confirm: confirm.status, release: release.status };
    }));

    for (const r of races) {
      const outcome = [r.confirm, r.release].sort().join('/');
      assert.equal(outcome, '200/409', `hold ${r.holdId}: confirm ${r.confirm}, release ${r.release}`);
    }
    const confirmed = races.filter((r) => r.confirm === 200).length;
    assert.deepEqual(await ticketCounts(pool, eventId), { AVAILABLE: 200 - 2 * confirmed, HELD: 0, SOLD: 2 * confirmed });
    // Exactly the holds that won confirm have a booking; a released hold never does.
    const { rows } = await pool.query(
      `SELECT b.hold_id FROM bookings b JOIN holds h ON h.id = b.hold_id WHERE h.event_id = $1 AND h.status = 'CONFIRMED'`,
      [eventId],
    );
    const { rows: [{ n: total }] } = await pool.query(
      'SELECT count(*)::int AS n FROM bookings WHERE hold_id IN (SELECT id FROM holds WHERE event_id = $1)',
      [eventId],
    );
    assert.deepEqual([rows.length, total], [confirmed, confirmed]);
  } finally {
    await cleanup(pool, eventId);
  }
});
