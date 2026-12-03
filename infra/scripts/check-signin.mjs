// Proves passwordless sign-in (#77) works end to end through the edge proxy, with nothing stubbed:
// ask for a code -> sign in with it -> join the queue as the signed-in user -> get admitted -> reserve, and checks
// that another signed-in user can neither use that admission token nor see the hold.
//
//   AUTH_DEV_CODES=true npm run up      # the gateway then returns the code in the response, so no inbox is needed
//   npm run check:signin
//
// Env: PROXY_URL (http://localhost:8080), EVENT_ID (evt-demo-1; must exist in Postgres), ADMIT_TIMEOUT_MS (60000).
// Works with AUTH_REQUIRED=true or false; it reports which one the stack runs with.
import { randomBytes, randomUUID } from 'node:crypto';

const PROXY_URL = process.env.PROXY_URL ?? 'http://localhost:8080';
const EVENT_ID = process.env.EVENT_ID ?? 'evt-demo-1';
const ADMIT_TIMEOUT_MS = Number(process.env.ADMIT_TIMEOUT_MS ?? 60000);

let failed = false;
function check(ok, msg) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!ok) failed = true;
}

async function call(method, path, { body, headers = {}, cookie } = {}) {
  const res = await fetch(PROXY_URL + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  return { status: res.status, body: json, setCookie: res.headers.get('set-cookie') };
}

/** Sign in a fresh address the way a user would, with the code the gateway returned instead of emailing. */
async function signIn(label) {
  const email = `${label}-${randomBytes(4).toString('hex')}@example.com`;
  const sent = await call('POST', '/auth/code', { body: { email } });
  check(sent.status === 202, `code requested for ${label} -> ${sent.status}`);
  if (!sent.body.devCode) throw new Error('no devCode in the response: start the stack with AUTH_DEV_CODES=true');

  const wrongCode = String((Number(sent.body.devCode) + 1) % 1_000_000).padStart(6, '0');
  const wrong = await call('POST', '/auth/verify', { body: { email, code: wrongCode } });
  check(wrong.status === 401 && wrong.body.error === 'invalid_code', `a wrong code -> ${wrong.status} ${wrong.body.error}`);

  const ok = await call('POST', '/auth/verify', { body: { email, code: sent.body.devCode } });
  const cookie = ok.setCookie?.split(';')[0];
  check(ok.status === 200 && /^fg_session=.+/.test(cookie ?? '') && /HttpOnly/.test(ok.setCookie),
    `signed in as ${ok.body.userId} -> ${ok.status}, HttpOnly session cookie set`);
  return { email, userId: ok.body.userId, cookie };
}

try {
  // 1. Sign in, and the session says who we are.
  const alice = await signIn('alice');
  const me = await call('GET', '/auth/me', { cookie: alice.cookie });
  check(me.status === 200 && me.body.userId === alice.userId, `/auth/me -> ${me.status} ${me.body.userId}`);

  // 2. Join as the signed-in user (the body's userId is ignored) and wait for admission.
  const joined = await call('POST', '/queue/join', { cookie: alice.cookie, body: { eventId: EVENT_ID, userId: 'someone-else' } });
  check(joined.status === 200 && joined.body.queueToken, `joined ${EVENT_ID} (position ${joined.body.position})`);
  const started = Date.now();
  let status;
  do {
    status = (await call('GET', `/queue/status?token=${encodeURIComponent(joined.body.queueToken)}`)).body;
    if (status.state !== 'ADMITTED') await new Promise((r) => setTimeout(r, 500));
  } while (status.state === 'WAITING' && Date.now() - started < ADMIT_TIMEOUT_MS);
  if (status.state !== 'ADMITTED') throw new Error(`not admitted (state ${status.state}); is the admission service running?`);
  const token = status.admissionToken;
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  check(claims.sub === alice.userId, `admission token is bound to the signed-in user (sub ${claims.sub})`);

  // 3. Another signed-in user cannot use alice's token.
  const bob = await signIn('bob');
  const reserve = (who, key = randomUUID()) => call('POST', '/bookings/reserve', {
    cookie: who.cookie,
    headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': key },
    body: { eventId: EVENT_ID, userId: alice.userId, quantity: 1 },
  });
  const stolen = await reserve(bob);
  check(stolen.status === 403 && stolen.body.error === 'wrong_user_or_event', `bob with alice's token -> ${stolen.status} ${stolen.body.error}`);

  // 4. Alice reserves; only she can see the hold.
  const held = await reserve(alice);
  check(held.status === 201 && held.body.holdId, `alice reserves -> ${held.status}, hold ${held.body.holdId}`);
  const holdId = held.body.holdId;
  const own = await call('GET', `/bookings/${holdId}`, { cookie: alice.cookie });
  check(own.status === 200 && own.body.status === 'HELD', `alice sees her hold -> ${own.status} ${own.body.status}`);
  const peek = await call('GET', `/bookings/${holdId}`, { cookie: bob.cookie });
  check(peek.status === 404, `bob looks at alice's hold -> ${peek.status} ${peek.body.error}`);

  // 5. Without a session: refused when AUTH_REQUIRED=true, allowed (no owner check) when false.
  const anon = await call('GET', `/bookings/${holdId}`);
  const mode = anon.status === 401 ? 'true' : 'false';
  check((anon.status === 401 && anon.body.error === 'sign_in_required') || anon.status === 200,
    `no session -> ${anon.status}${anon.body.error ? ` ${anon.body.error}` : ''} (AUTH_REQUIRED=${mode})`);

  // 6. Logout clears the cookie.
  const out = await call('POST', '/auth/logout', { cookie: alice.cookie });
  check(out.status === 204 && /Max-Age=0/.test(out.setCookie ?? ''), `logout -> ${out.status}, cookie cleared`);
  console.log(`      (hold ${holdId} stays HELD; the expiry worker returns its seat after HOLD_TTL_SECONDS.)`);
} catch (err) {
  check(false, err.message);
}

console.log(failed ? '\nSign-in check FAILED' : '\nSign-in check passed');
process.exit(failed ? 1 : 0);
