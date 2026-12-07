// Admin event creation (#169): only signed-in users in ADMIN_EMAILS reach inventory; the projector is asked to
// list the new event. Inventory and projector are stubs; Redis is needed only because buildApp takes a client.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, signTestSession } from '@flashgate/common';
import { buildApp } from '../src/app.js';
import { parseAdminEmails, isAdmin } from '../src/admin.js';
import { tryConnect, listen, REDIS_URL } from './helpers.js';

const SECRET = 'gateway-admin-test-secret';
const ADMIN = 'Boss@Example.com';

let redis;
let gateway;
let inventory;
let projector;
const calls = [];
let projectorStatus = 200;

before(async () => {
  redis = await tryConnect();
  if (!redis) return;
  const inv = createApp('inventory-stub').app;
  inv.post('/inventory/events', (req, res) => {
    calls.push({ to: 'inventory', body: req.body });
    if (req.body.id === 'evt-taken') return res.status(409).json({ error: 'event_exists' });
    res.status(201).json({ id: req.body.id ?? 'evt-new', name: req.body.name, seats: req.body.seats });
  });
  inventory = listen(inv);
  const proj = createApp('projector-stub').app;
  proj.post('/read-model/events/:eventId/refresh', (req, res) => {
    calls.push({ to: 'projector', eventId: req.params.eventId });
    res.status(projectorStatus).json({});
  });
  projector = listen(proj);
  gateway = listen(buildApp({
    redis, secret: 'admission-secret', bookingUrl: 'http://127.0.0.1:9', sessionSecret: SECRET,
    adminEmails: parseAdminEmails(` ${ADMIN} , other@example.com,`), inventoryUrl: inventory.base, projectorUrl: projector.base,
  }).app);
});
after(async () => {
  await gateway?.close();
  await inventory?.close();
  await projector?.close();
  await redis?.quit();
});

const skipIfNoRedis = (t) => { if (!redis) { t.skip(`Redis not reachable at ${REDIS_URL}`); return true; } };
const cookie = (email) => ({ Cookie: `fg_session=${signTestSession({ email, secret: SECRET })}` });
const create = (body, headers = {}) => fetch(`${gateway.base}/admin/events`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});

test('parseAdminEmails / isAdmin compare emails case-insensitively', () => {
  const admins = parseAdminEmails('A@x.com, ,b@y.com');
  assert.deepEqual([...admins], ['a@x.com', 'b@y.com']);
  assert.equal(isAdmin({ email: 'a@X.com' }, admins), true);
  assert.equal(isAdmin({ email: 'c@x.com' }, admins), false);
  assert.equal(isAdmin(null, admins), false);
  assert.equal(isAdmin({ email: 'a@x.com' }, parseAdminEmails(undefined)), false);
});

test('401 without a session, 403 for a non-admin; neither reaches inventory', async (t) => {
  if (skipIfNoRedis(t)) return;
  calls.length = 0;
  const anon = await create({ name: 'x' });
  assert.deepEqual([anon.status, (await anon.json()).error], [401, 'sign_in_required']);
  const user = await create({ name: 'x' }, cookie('fan@example.com'));
  assert.deepEqual([user.status, (await user.json()).error], [403, 'forbidden']);
  assert.equal(calls.length, 0);
});

test('/auth/me tells the frontend who is an admin', async (t) => {
  if (skipIfNoRedis(t)) return;
  const admin = await (await fetch(`${gateway.base}/auth/me`, { headers: cookie('boss@example.com') })).json();
  assert.equal(admin.isAdmin, true);
  const fan = await (await fetch(`${gateway.base}/auth/me`, { headers: cookie('fan@example.com') })).json();
  assert.equal(fan.isAdmin, false);
});

test('an admin creates an event: inventory saves it, the projector lists it', async (t) => {
  if (skipIfNoRedis(t)) return;
  calls.length = 0;
  projectorStatus = 200;
  const res = await create({ id: 'evt-admin-1', name: 'Show', seats: 10 }, cookie('boss@example.com'));
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { id: 'evt-admin-1', name: 'Show', seats: 10, listed: true });
  assert.deepEqual(calls, [
    { to: 'inventory', body: { id: 'evt-admin-1', name: 'Show', seats: 10 } },
    { to: 'projector', eventId: 'evt-admin-1' },
  ]);
});

test('inventory errors pass through; a failed refresh still returns 201 with listed: false', async (t) => {
  if (skipIfNoRedis(t)) return;
  const taken = await create({ id: 'evt-taken', name: 'Show', seats: 1 }, cookie(ADMIN));
  assert.deepEqual([taken.status, (await taken.json()).error], [409, 'event_exists']);

  projectorStatus = 500;
  const res = await create({ id: 'evt-admin-2', name: 'Show', seats: 1 }, cookie(ADMIN));
  assert.equal(res.status, 201);
  assert.equal((await res.json()).listed, false);
  projectorStatus = 200;
});
