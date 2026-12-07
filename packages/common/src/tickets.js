import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Rotating ticket codes (#145), in common so that whatever else shows a ticket (e.g. a Wallet pass later) signs it
 * the same way booking's door check verifies it. Like a TOTP:
 *
 *   FG1.<ticketId>.<window>.<mac>   window = floor(unix seconds / 15)
 *                                   mac    = first 16 base64url chars (96 bits) of
 *                                            HMAC-SHA256(TICKET_CODE_SECRET, "flashgate-ticket:v1:<ticketId>:<holdId>:<generation>:<window>")
 *
 * The QR code on the owner's phone changes every 15 s, so a screenshot or a forwarded picture goes stale.
 * `generation` is the ticket's transfer count (tickets.transfers): a face-value transfer bumps it, so every code the
 * previous owner had stops working at once. The hold id ties a code to one sale. Neither is in the code itself: the
 * door reads them from the ticket row before it checks the mac; the window is in it so the door can tell a stale code
 * ("expired") from a forged one ("invalid") without a lookup.
 */

export const TICKET_CODE_PERIOD_SECONDS = 15;
const MAC_CHARS = 16;
// Ticket ids are BIGSERIAL; 18 digits keeps any match inside bigint, so a lookup never errors on a crafted id.
const CODE_RE = /^FG1\.([1-9]\d{0,17})\.(\d{1,12})\.([A-Za-z0-9_-]{16})$/;

export const ticketWindowAt = (ms, periodSeconds = TICKET_CODE_PERIOD_SECONDS) => Math.floor(ms / 1000 / periodSeconds);

const mac = (secret, { ticketId, holdId, generation = 0 }, window) => createHmac('sha256', secret)
  .update(`flashgate-ticket:v1:${ticketId}:${holdId}:${generation}:${window}`).digest('base64url').slice(0, MAC_CHARS);

/** @param {{ ticketId: string, holdId: string, generation?: number }} ticket */
export function rotatingTicketCode(secret, ticket, window) {
  return `FG1.${ticket.ticketId}.${window}.${mac(secret, ticket, window)}`;
}

/**
 * Split a scanned string into its parts, or null if it is not a FlashGate ticket code.
 * @returns {{ ticketId: string, window: number, mac: string } | null}
 */
export function parseTicketCode(code) {
  const m = typeof code === 'string' ? CODE_RE.exec(code) : null;
  return m ? { ticketId: m[1], window: Number(m[2]), mac: m[3] } : null;
}

/**
 * Does the parsed code's mac match this ticket at this generation? Constant-time.
 * @param {{ window: number, mac: string }} parsed  from parseTicketCode
 * @param {{ ticketId: string, holdId: string, generation?: number }} ticket  from the database
 */
export function ticketCodeMatches(secret, parsed, ticket) {
  return timingSafeEqual(Buffer.from(parsed.mac), Buffer.from(mac(secret, ticket, parsed.window)));
}

/*
 * Columns and the audit table for transfers and single entry (#145). Additive. Postgres runs schema.sql only on an
 * empty volume, so a database created before them gets them from here: booking calls this at start-up, and booking
 * and inventory call it again if a query finds a column missing (withTicketColumns).
 * ticket_transfers has no foreign key on purpose: an audit row should outlive the ticket row, and a key would put a
 * lock on tickets (the hottest table) into every transfer and every schema load.
 */
const TICKET_COLUMNS = ['owner_id', 'transfers', 'checked_in_at'];
export const TICKET_SCHEMA_DDL = `
  ALTER TABLE tickets ADD COLUMN IF NOT EXISTS owner_id TEXT,
                      ADD COLUMN IF NOT EXISTS transfers INTEGER NOT NULL DEFAULT 0,
                      ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ;
  CREATE INDEX IF NOT EXISTS tickets_owner_idx ON tickets (owner_id) WHERE owner_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS ticket_transfers (
    id               BIGSERIAL PRIMARY KEY,
    ticket_id        BIGINT NOT NULL,
    from_user_id     TEXT NOT NULL,
    to_user_id       TEXT NOT NULL,
    face_value_cents INTEGER NOT NULL,
    price_cents      INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0 AND price_cents <= face_value_cents),
    transferred_at   TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS ticket_transfers_ticket_idx ON ticket_transfers (ticket_id);`;

/**
 * Add the transfer / single-entry columns and table if any is missing. Looks first, so on a current database it
 * takes no lock on tickets. The ALTER waits at most 5 s for the table lock (it fails instead of stalling holds).
 * @returns {Promise<boolean>} true if it changed the schema
 */
export async function ensureTicketColumns(pool) {
  const present = async (q) => {
    const { rows } = await q.query(
      `SELECT (SELECT count(*)::int FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'tickets' AND column_name = ANY($1)) AS columns,
              to_regclass('ticket_transfers') IS NOT NULL AS audit`,
      [TICKET_COLUMNS],
    );
    return rows[0].columns === TICKET_COLUMNS.length && rows[0].audit;
  };
  if (await present(pool)) return false;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(273009)'); // one service migrates, the others wait and see it done
    if (await present(client)) {
      await client.query('COMMIT');
      return false;
    }
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(TICKET_SCHEMA_DDL);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Run `fn`; if Postgres says a column or table is missing (42703 / 42P01), add the ticket columns and run it once more. */
export async function withTicketColumns(pool, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err?.code !== '42703' && err?.code !== '42P01') throw err;
    await ensureTicketColumns(pool);
    return fn();
  }
}
