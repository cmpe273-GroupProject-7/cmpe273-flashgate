import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  createPool, DEFAULT_DATABASE_URL, TICKET_CODE_PERIOD_SECONDS, ticketWindowAt, rotatingTicketCode,
  parseTicketCode, ticketCodeMatches, ensureTicketColumns, withTicketColumns,
} from '../src/index.js';

// #145 rotating ticket codes (booking shows them and checks them at the door).

const SECRET = 'ticket-test-secret';
const T0 = Date.UTC(2026, 11, 7, 18, 0, 0); // a window boundary (divisible by 15 s)
const W0 = ticketWindowAt(T0);
const TICKET = { ticketId: '42', holdId: '0b6f7c1e-2f43-4c43-9a59-2e1f0f6d8a11', generation: 0 };
const macOf = (code) => code.split('.').at(-1);

test('a code is FG1.<ticketId>.<window>.<16-char mac>', () => {
  const code = rotatingTicketCode(SECRET, TICKET, W0);
  assert.match(code, new RegExp(`^FG1\\.42\\.${W0}\\.[A-Za-z0-9_-]{16}$`));
  assert.equal(rotatingTicketCode(SECRET, TICKET, W0), code, 'deterministic');
  assert.equal(ticketWindowAt(T0 + TICKET_CODE_PERIOD_SECONDS * 1000 - 1), W0, 'one window lasts 15 s');
  assert.equal(ticketWindowAt(T0 + TICKET_CODE_PERIOD_SECONDS * 1000), W0 + 1);
});

test('the mac changes with the ticket, hold, transfer count, window and secret', () => {
  const base = macOf(rotatingTicketCode(SECRET, TICKET, W0));
  const others = [
    rotatingTicketCode(SECRET, { ...TICKET, ticketId: '43' }, W0),
    rotatingTicketCode(SECRET, { ...TICKET, holdId: '1b6f7c1e-2f43-4c43-9a59-2e1f0f6d8a11' }, W0),
    rotatingTicketCode(SECRET, { ...TICKET, generation: 1 }, W0),
    rotatingTicketCode(SECRET, TICKET, W0 + 1),
    rotatingTicketCode('another-secret', TICKET, W0),
  ];
  for (const other of others) assert.notEqual(macOf(other), base, other);
});

test('parseTicketCode splits a code and rejects anything else', () => {
  const rotating = rotatingTicketCode(SECRET, TICKET, W0);
  assert.deepEqual(parseTicketCode(rotating), { ticketId: '42', window: W0, mac: macOf(rotating) });
  const mac = macOf(rotating);
  for (const junk of [undefined, 42, '', 'hello', 'https://example.com', `FG2.42.${W0}.${mac}`, `FG1.042.${W0}.${mac}`,
    `FG1.1234567890123456789.${W0}.${mac}`, `${rotating}x`, `FG1.42.${mac}`, `fg1.42.${W0}.${mac}`]) {
    assert.equal(parseTicketCode(junk), null, String(junk));
  }
});

test('ticketCodeMatches accepts only the exact ticket, hold and generation', () => {
  const rotating = parseTicketCode(rotatingTicketCode(SECRET, TICKET, W0));
  assert.ok(ticketCodeMatches(SECRET, rotating, TICKET));
  assert.ok(!ticketCodeMatches(SECRET, rotating, { ...TICKET, generation: 1 }), 'after a transfer');
  assert.ok(!ticketCodeMatches(SECRET, rotating, { ...TICKET, holdId: '1b6f7c1e-2f43-4c43-9a59-2e1f0f6d8a11' }));
  assert.ok(!ticketCodeMatches('another-secret', rotating, TICKET));
  assert.ok(!ticketCodeMatches(SECRET, { ...rotating, window: W0 - 1 }, TICKET), 'window edited to look fresh');
});

// --- ensureTicketColumns against a pre-#145 copy of the tickets table ---------------------------------------------

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
const schema = `common_tickets_test_${randomBytes(4).toString('hex')}`;
let admin;
let pool;
before(async () => {
  admin = createPool({ connectionString: DATABASE_URL, max: 2, connectionTimeoutMillis: 2000 });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    // The tickets table as it was before #145 (no foreign keys needed here).
    await admin.query(`CREATE TABLE ${schema}.tickets (
      id BIGSERIAL PRIMARY KEY, event_id TEXT NOT NULL, seat_label TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'AVAILABLE', hold_id UUID)`);
    await admin.query(`INSERT INTO ${schema}.tickets (event_id, seat_label) VALUES ('evt', 'GA-1')`);
  } catch {
    await admin.end();
    admin = null;
    return;
  }
  pool = createPool({ connectionString: DATABASE_URL, max: 3, options: `-c search_path=${schema}` });
});
after(async () => {
  await pool?.end();
  if (!admin) return;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});
const skipIfNoPg = (t) => { if (!admin) { t.skip(`Postgres not reachable at ${DATABASE_URL}`); return true; } };

test('ensureTicketColumns adds the columns and audit table once; withTicketColumns retries a query that missed them', async (t) => {
  if (skipIfNoPg(t)) return;
  const query = () => pool.query('SELECT owner_id, transfers, checked_in_at FROM tickets');
  await assert.rejects(query(), (err) => err.code === '42703');

  const { rows } = await withTicketColumns(pool, query);
  assert.deepEqual(rows, [{ owner_id: null, transfers: 0, checked_in_at: null }], 'existing rows get the defaults');
  const { rows: [audit] } = await pool.query(`SELECT to_regclass('ticket_transfers') IS NOT NULL AS present`);
  assert.equal(audit.present, true);
  assert.equal(await ensureTicketColumns(pool), false, 'nothing left to add');

  // The no-markup rule is in the table too.
  await assert.rejects(
    pool.query(`INSERT INTO ticket_transfers (ticket_id, from_user_id, to_user_id, face_value_cents, price_cents) VALUES (1, 'a', 'b', 5000, 5001)`),
    (err) => err.code === '23514',
  );
  await assert.rejects(withTicketColumns(pool, () => pool.query('SELECT nope FROM tickets')), (err) => err.code === '42703', 'a real typo still fails');
});

test('ensureTicketColumns run by several services at once changes the schema once', async (t) => {
  if (skipIfNoPg(t)) return;
  await admin.query(`ALTER TABLE ${schema}.tickets DROP COLUMN IF EXISTS checked_in_at`);
  const results = await Promise.all([ensureTicketColumns(pool), ensureTicketColumns(pool), ensureTicketColumns(pool)]);
  assert.deepEqual(results.filter(Boolean), [true]);
});
