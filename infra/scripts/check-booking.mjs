// Proves a real admission token gets a user from the waiting room into booking (integration step I1):
// join through the edge proxy, wait until admission lets the user in, then reserve with the token admission signed.
// Nothing is stubbed: proxy -> ingress -> Redis <- admission, then proxy -> gateway -> booking -> inventory -> Postgres.
//
//   npm run up            # or: docker compose -f infra/docker-compose.yml up -d --build proxy ingress-1 ingress-2 ingress-3 admission gateway booking inventory
//   npm run check:booking
//
// Env: PROXY_URL (http://localhost:8080), EVENT_ID (evt-demo-1; must exist in Postgres), ADMIT_TIMEOUT_MS (60000),
//      PAY=1 to also start payment. Without PAY the hold is left HELD and the expiry worker returns its seat after
//      HOLD_TTL_SECONDS; with PAY it stays PAYMENT_PENDING until the saga (S5) settles it.
import { randomBytes, randomUUID } from 'node:crypto';

const PROXY_URL = process.env.PROXY_URL ?? 'http://localhost:8080';
const EVENT_ID = process.env.EVENT_ID ?? 'evt-demo-1';
const ADMIT_TIMEOUT_MS = Number(process.env.ADMIT_TIMEOUT_MS ?? 60000);
const PAY = process.env.PAY === '1';

const userId = `i1-check-${randomBytes(4).toString('hex')}`;
let failed = false;

function check(ok, msg) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!ok) failed = true;
}

async function call(method, path, { body, headers = {} } = {}) {
  const res = await fetch(PROXY_URL + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 200) }; }
  return { status: res.status, body: json, upstream: res.headers.get('x-upstream') };
}

const reserve = (token, key, as = userId) => call('POST', '/bookings/reserve', {
  headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': key },
  body: { eventId: EVENT_ID, userId: as, quantity: 1 },
});

try {
  // 1. Join the waiting room and wait for admission to let this user in.
  const joined = await call('POST', '/queue/join', { body: { eventId: EVENT_ID, userId } });
  check(joined.status === 200 && joined.body.queueToken, `joined ${EVENT_ID} as ${userId} (position ${joined.body.position}, via ${joined.upstream})`);
  const queueToken = joined.body.queueToken;

  const started = Date.now();
  let status;
  do {
    status = (await call('GET', `/queue/status?token=${encodeURIComponent(queueToken)}`)).body;
    if (status.state !== 'ADMITTED') await new Promise((r) => setTimeout(r, 500));
  } while (status.state === 'WAITING' && Date.now() - started < ADMIT_TIMEOUT_MS);
  check(status.state === 'ADMITTED' && status.admissionToken, `admitted after ${((Date.now() - started) / 1000).toFixed(1)}s (state ${status.state})`);
  if (status.state !== 'ADMITTED') throw new Error('not admitted; is the admission service running?');
  const token = status.admissionToken;

  // The token is admission's real JWT, bound to this user, event and place in line (contracts/admission-token.md).
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  check(claims.sub === userId && claims.eid === EVENT_ID && claims.qt === queueToken,
    `admission token is bound to this user, event and queue token (seq ${claims.seq}, expires in ${claims.exp - Math.floor(Date.now() / 1000)}s)`);

  // 2. Reserve through the gateway with that token.
  const key = randomUUID();
  const first = await reserve(token, key);
  check(first.status === 201 && first.body.holdId && first.body.ticketIds?.length === 1,
    `reserve with the real token -> ${first.status}, hold ${first.body.holdId}, seat ${first.body.ticketIds?.[0]} (via ${first.upstream})`);
  const holdId = first.body.holdId;

  const retry = await reserve(token, key);
  check(retry.status === 201 && retry.body.holdId === holdId, `retry with the same Idempotency-Key -> ${retry.status}, same hold`);

  const second = await reserve(token, randomUUID());
  check(second.status === 409 && second.body.error === 'token_already_used', `a second reservation with the same token -> ${second.status} ${second.body.error}`);

  const stolen = await reserve(token, randomUUID(), `${userId}-other`);
  check(stolen.status === 403 && stolen.body.error === 'wrong_user_or_event', `the token used for another user -> ${stolen.status} ${stolen.body.error}`);

  const [h, p, s] = token.split('.');
  const tampered = `${h}.${p}.${s.slice(0, -2)}${s.endsWith('AA') ? 'BB' : 'AA'}`;
  const forged = await reserve(tampered, randomUUID());
  check(forged.status === 401 && forged.body.error === 'invalid_token', `a tampered token -> ${forged.status} ${forged.body.error}`);

  // 3. The hold is visible through the gateway; optionally start payment.
  const got = await call('GET', `/bookings/${holdId}`);
  check(got.status === 200 && got.body.status === 'HELD', `GET /bookings/${holdId} -> ${got.status} ${got.body.status}`);

  if (PAY) {
    const paid = await call('POST', `/bookings/${holdId}/pay`, { headers: { 'Idempotency-Key': randomUUID() }, body: { paymentMethod: 'tok_visa' } });
    check(paid.status === 202, `pay -> ${paid.status}`);
    const after = await call('GET', `/bookings/${holdId}`);
    check(after.body.status === 'PAYMENT_PENDING', `status after pay -> ${after.body.status}`);
  } else {
    console.log(`      (hold ${holdId} stays HELD; the expiry worker returns its seat after HOLD_TTL_SECONDS. PAY=1 also starts payment.)`);
  }
} catch (err) {
  check(false, err.message);
}

console.log(failed ? '\nBooking check FAILED' : '\nBooking check passed');
process.exit(failed ? 1 : 0);
