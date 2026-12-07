import { withTransaction } from '@flashgate/common';

/**
 * The sections table and tickets.section_id that countSeats() reads (#134), the same statements as
 * contracts/db/schema.sql. The AWS database was created before them and deploys do not re-run schema.sql
 * (it only runs on an empty Postgres volume), so the projector adds them at start-up if they are missing,
 * like the saga does for its admission columns (#127). All of it is additive: nothing else reads these yet.
 */
export const SECTIONS_SQL = `
CREATE TABLE IF NOT EXISTS sections (
  id           TEXT PRIMARY KEY,
  event_id     TEXT NOT NULL REFERENCES events(id),
  name         TEXT NOT NULL,
  tier         TEXT NOT NULL,
  price_cents  INTEGER NOT NULL CHECK (price_cents >= 0),
  map_shape_id TEXT,
  view_image   TEXT,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  UNIQUE (event_id, name)
);
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS section_id TEXT REFERENCES sections(id);
CREATE INDEX IF NOT EXISTS tickets_section_idx ON tickets (section_id) WHERE section_id IS NOT NULL;`;
const SECTIONS_LOCK = 273011;

async function haveSections(q) {
  const { rows: [row] } = await q.query(`
    SELECT to_regclass('sections') IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'tickets' AND column_name = 'section_id')
       AS ok`);
  return row.ok;
}

/** Adds the sections schema if this database lacks it. Returns true if it changed the database. */
export async function ensureSectionsSchema(pool) {
  if (await haveSections(pool)) return false; // the usual case: no DDL, no lock
  return withTransaction(pool, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [SECTIONS_LOCK]); // projector copies starting together
    if (await haveSections(tx)) return false;
    await tx.query(SECTIONS_SQL);
    return true;
  });
}
