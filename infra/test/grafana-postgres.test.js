import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createPool, DEFAULT_DATABASE_URL } from '@flashgate/common';
import { compose, dashboards, panelsOf, read, readYaml, INFRA, ROOT } from './helpers.js';

// T8: the sale dashboard reads Postgres through Grafana's read-only role. Static checks always run; the live ones
// need Postgres (as in CI) and the psql client, and skip otherwise, like the service tests.
const SQL_FILE = join(INFRA, 'postgres', 'grafana-readonly.sql');
const SQL = read(SQL_FILE);
const DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
const ds = readYaml(INFRA, 'grafana', 'provisioning', 'datasources', 'postgres.yml').datasources[0];
const c = compose();
const DEV_PASSWORD = c.services['grafana-db-init'].environment.GRAFANA_DB_PASSWORD.match(/:-([^}]+)\}/)[1];

const sqlTargets = dashboards().flatMap(({ file, json }) => panelsOf(json)
  .flatMap((p) => (p.targets ?? []).filter((t) => t.datasource?.uid === ds.uid).map((t) => ({ file, title: p.title, sql: t.rawSql }))));

/** What Grafana sends after expanding its macros and the $event variable (All -> allValue ".*"). */
const expand = (sql) => sql
  .replace(/\$__timeGroupAlias\((\w+),[^)]*\)/g, "date_trunc('minute', $1) AS time")
  .replace(/\$__timeFilter\((\w+)\)/g, "$1 > now() - interval '1 hour'")
  .replaceAll('${event:regex}', '.*');

const grantedViews = new Set([...SQL.matchAll(/^GRANT SELECT ON (.+) TO grafana_ro;$/gm)]
  .flatMap((m) => m[1].split(',').map((s) => s.trim())));

test('there are SQL panels, and they read only the views granted to grafana_ro', () => {
  assert.ok(sqlTargets.length >= 4, 'expected the oversell / inventory / holds / bookings panels');
  for (const { title, sql } of sqlTargets) {
    const relations = [...sql.matchAll(/\b(?:FROM|JOIN)\s+([\w.]+)/gi)].map((m) => m[1]);
    assert.ok(relations.length > 0, `"${title}" reads nothing`);
    for (const r of relations) assert.ok(grantedViews.has(r), `"${title}" reads ${r}, which grafana_ro may not`);
  }
  for (const v of grantedViews) assert.match(SQL, new RegExp(`CREATE OR REPLACE VIEW ${v.replace('.', '\\.')} AS`));
  assert.doesNotMatch(SQL, /GRANT (?!USAGE ON SCHEMA grafana|SELECT ON grafana\.)/, 'grafana_ro gets nothing else');
});

test('the Postgres datasource logs in as grafana_ro with the password compose gives Grafana', () => {
  assert.equal(ds.uid, 'postgres');
  assert.equal(ds.user, 'grafana_ro');
  assert.equal(ds.secureJsonData.password, '$GRAFANA_DB_PASSWORD');
  assert.equal(ds.isDefault, false);
  const pg = c.services.postgres.environment;
  assert.equal(ds.jsonData.database, pg.POSTGRES_DB);
  assert.equal(ds.url, 'postgres:5432');
});

test('compose creates the role before Grafana starts, with the same password on both sides', () => {
  const init = c.services['grafana-db-init'];
  const grafana = c.services.grafana;
  assert.equal(init.environment.GRAFANA_DB_PASSWORD, grafana.environment.GRAFANA_DB_PASSWORD);
  assert.ok(grafana.depends_on.includes('grafana-db-init'));
  assert.ok(init.depends_on.includes('postgres'));
  assert.equal(init.image, c.services.postgres.image, 'same psql as the server');
  assert.ok(init.volumes.includes('./postgres/grafana-readonly.sql:/grafana-readonly.sql:ro'));
  assert.match(init.command.join(' '), /grafana_password="\$\$GRAFANA_DB_PASSWORD" -f \/grafana-readonly\.sql/);
  assert.equal(init.environment.PGPASSWORD, c.services.postgres.environment.POSTGRES_PASSWORD);
});

// ---- live checks -------------------------------------------------------------------------------------------

const hasPsql = spawnSync('psql', ['--version']).status === 0;
const owner = createPool({ connectionString: DATABASE_URL, max: 2, connectionTimeoutMillis: 2000 });
owner.on('error', () => {});
const reachable = await owner.query('SELECT 1').then(() => true, () => false);
let ro;
after(async () => { await ro?.end(); await owner.end(); });

async function setup(t) {
  if (!reachable) return t.skip(`Postgres not reachable at ${DATABASE_URL}`), false;
  if (!hasPsql) return t.skip('psql client not installed'), false;
  if (!ro) {
    await owner.query(read(ROOT, 'contracts', 'db', 'schema.sql'));
    initRole();
    const url = new URL(DATABASE_URL);
    url.username = 'grafana_ro';
    url.password = DEV_PASSWORD;
    ro = createPool({ connectionString: url.toString(), max: 2 });
    ro.on('error', () => {});
  }
  return true;
}

function initRole() {
  execFileSync('psql', [DATABASE_URL, '-q', '-v', 'ON_ERROR_STOP=1', '-v', `grafana_password=${DEV_PASSWORD}`, '-f', SQL_FILE],
    { stdio: ['ignore', 'ignore', 'pipe'] });
}

test('the role script is safe to re-run (compose runs it on every up)', async (t) => {
  if (!(await setup(t))) return;
  initRole();
  initRole();
  const { rows } = await ro.query('SELECT current_user AS u');
  assert.equal(rows[0].u, 'grafana_ro');
});

test('every SQL panel runs as grafana_ro', async (t) => {
  if (!(await setup(t))) return;
  for (const { file, title, sql } of sqlTargets) {
    await assert.doesNotReject(ro.query(expand(sql)), `${file} "${title}"`);
  }
});

test('grafana_ro cannot read the tables, write, or create anything', async (t) => {
  if (!(await setup(t))) return;
  for (const table of ['tickets', 'holds', 'bookings', 'saga_state', 'payments', 'outbox']) {
    await assert.rejects(ro.query(`SELECT 1 FROM public.${table} LIMIT 1`), /permission denied/, table);
  }
  const client = await ro.connect();
  try {
    await client.query('SET default_transaction_read_only = off'); // a viewer can send this too
    await assert.rejects(client.query("UPDATE public.tickets SET status = 'AVAILABLE'"), /permission denied/);
    await assert.rejects(client.query('CREATE TABLE public.x (i int)'), /permission denied/);
    await assert.rejects(client.query('CREATE TABLE grafana.x (i int)'), /permission denied/);
    await assert.rejects(client.query('CREATE TEMP TABLE x (i int)'), /permission denied/);
    await assert.rejects(client.query('SELECT pg_sleep(10)'), /statement timeout/);
  } finally {
    client.release();
  }
});

test('the oversell view counts a seat sold twice, and the dashboard shows it', async (t) => {
  if (!(await setup(t))) return;
  const evt = `evt-t8-${randomUUID().slice(0, 8)}`;
  const [holdA, holdB] = [randomUUID(), randomUUID()];
  const oversell = async () => (await ro.query('SELECT * FROM grafana.oversell WHERE event_id = $1', [evt])).rows[0];
  const stat = sqlTargets.find((s) => s.title === 'Oversold seats').sql.replaceAll('${event:regex}', evt);
  try {
    await owner.query("INSERT INTO events (id, name, venue, starts_at) VALUES ($1, 'T8 test', 'test', now())", [evt]);
    const { rows: seats } = await owner.query(
      "INSERT INTO tickets (event_id, seat_label) SELECT $1, 'S-' || g FROM generate_series(1, 3) g RETURNING id", [evt]);
    const seat = String(seats[0].id);
    // A buys seat 1 the normal way: hold, SOLD to A, confirmed booking, saga record of the seat.
    const buy = async (hold) => {
      await owner.query("INSERT INTO holds (id, event_id, user_id, status, expires_at, idempotency_key) VALUES ($1, $2, $3, 'CONFIRMED', now(), $4)", [hold, evt, `u-${hold}`, hold]);
      await owner.query("UPDATE tickets SET status = 'SOLD', hold_id = $1 WHERE id = $2", [hold, seat]);
      await owner.query("INSERT INTO bookings (id, hold_id, user_id, status) VALUES ($1, $1, $2, 'CONFIRMED')", [hold, `u-${hold}`]);
      await owner.query("INSERT INTO saga_state (hold_id, event_id, user_id, ticket_ids, amount_cents, status) VALUES ($1, $2, $3, $4, 5000, 'CONFIRMED')",
        [hold, evt, `u-${hold}`, [seat]]);
    };
    await buy(holdA);
    assert.deepEqual(await oversell(), { event_id: evt, seats_sold_twice: 0, confirmed_not_sold: 0, sold_without_booking: 0, over_capacity: 0, oversold: 0 });
    const inv = (await ro.query('SELECT capacity, available, held, sold FROM grafana.inventory WHERE event_id = $1', [evt])).rows[0];
    assert.deepEqual(inv, { capacity: 3, available: 2, held: 0, sold: 1 });

    // The bug the panel exists for: the same seat sold again to B. The tickets table still looks fine (1 SOLD).
    await buy(holdB);
    assert.deepEqual(await oversell(), { event_id: evt, seats_sold_twice: 1, confirmed_not_sold: 1, sold_without_booking: 0, over_capacity: 0, oversold: 1 });
    assert.equal(Number((await ro.query(expand(stat))).rows[0].oversold), 1);
  } finally {
    await owner.query('DELETE FROM saga_state WHERE event_id = $1', [evt]);
    await owner.query('DELETE FROM bookings WHERE hold_id = ANY($1::uuid[])', [[holdA, holdB]]);
    await owner.query('DELETE FROM tickets WHERE event_id = $1', [evt]);
    await owner.query('DELETE FROM holds WHERE event_id = $1', [evt]);
    await owner.query('DELETE FROM events WHERE id = $1', [evt]);
  }
});
