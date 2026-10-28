// Proves FIFO holds across the ingress replicas behind the edge proxy (T2, and drill D1).
//
//   npm run up            # or: docker compose -f infra/docker-compose.yml up -d redis ingress-1 ingress-2 ingress-3 proxy
//   npm run check:fifo
//
// Env: PROXY_URL (http://localhost:8080), REDIS_URL (redis://localhost:6379),
//      EXPECT_REPLICAS (3; set 2 when one replica is stopped), CONCURRENT (600 users), IN_FLIGHT (200 open requests).
import { Redis } from 'ioredis';
import { randomBytes } from 'node:crypto';

const PROXY_URL = process.env.PROXY_URL ?? 'http://localhost:8080';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const EXPECT_REPLICAS = Number(process.env.EXPECT_REPLICAS ?? 3);
const CONCURRENT = Number(process.env.CONCURRENT ?? 600);
const IN_FLIGHT = Number(process.env.IN_FLIGHT ?? 200);
const SEQUENTIAL = 30;

const eventId = `fifo-check-${randomBytes(4).toString('hex')}`;
const tag = `{evt:${eventId}}`;
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, retryStrategy: () => null });
redis.on('error', () => {}); // surfaced by the first command instead
let failed = false;

function check(ok, msg) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!ok) failed = true;
}

async function join(userId) {
  const res = await fetch(`${PROXY_URL}/queue/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventId, userId }),
  });
  if (!res.ok) throw new Error(`join ${userId}: HTTP ${res.status}`);
  return { ...(await res.json()), upstream: res.headers.get('x-upstream') };
}

// Run fn over items with at most IN_FLIGHT requests open, like many browsers rather than one giant SYN flood.
async function pool(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(IN_FLIGHT, items.length) }, worker));
  return out;
}

// Sequence number for a queue token. If admission already moved the user, read `seq` from their token.
async function seqOf(queueToken) {
  const score = await redis.zscore(`${tag}:queue`, queueToken);
  if (score !== null) return Number(score);
  const jwt = await redis.hget(`${tag}:admitted`, queueToken);
  if (!jwt) throw new Error(`token ${queueToken} is neither queued nor admitted`);
  return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url')).seq;
}

try {
  // 1. One user at a time, spread over the replicas: sequence must follow request order exactly.
  const sequential = [];
  for (let i = 0; i < SEQUENTIAL; i++) sequential.push(await join(`seq-${i}`));
  const seqs = await Promise.all(sequential.map((j) => seqOf(j.queueToken)));
  const upstreams = new Set(sequential.map((j) => j.upstream));
  check(upstreams.size >= EXPECT_REPLICAS, `sequential joins hit ${upstreams.size} replicas (${[...upstreams].join(', ')}), expected ${EXPECT_REPLICAS}`);
  check(seqs.every((s, i) => s === i + 1), `sequential joins got sequence 1..${SEQUENTIAL} in request order`);

  // 2. A burst of concurrent joins plus duplicate re-joins: every user gets exactly one place, no gaps, no duplicates.
  const users = Array.from({ length: CONCURRENT }, (_, i) => `burst-${i}`);
  const dupes = users.slice(0, Math.floor(CONCURRENT / 5));
  const burst = await pool([...users, ...dupes], join);
  const tokenByUser = new Map();
  let consistent = true;
  for (const [i, r] of burst.entries()) {
    const user = i < users.length ? users[i] : dupes[i - users.length];
    if (tokenByUser.has(user) && tokenByUser.get(user) !== r.queueToken) consistent = false;
    tokenByUser.set(user, r.queueToken);
  }
  check(consistent, `${dupes.length} duplicate joins got the same token as the first join`);
  const burstSeqs = (await Promise.all(users.map((u) => seqOf(tokenByUser.get(u))))).sort((a, b) => a - b);
  const expected = Array.from({ length: CONCURRENT }, (_, i) => SEQUENTIAL + i + 1);
  check(JSON.stringify(burstSeqs) === JSON.stringify(expected), `${CONCURRENT} concurrent joins got sequence ${SEQUENTIAL + 1}..${SEQUENTIAL + CONCURRENT}, no gaps or duplicates`);
  // X-Upstream lists every replica tried ("a:3001, b:3001") when the proxy failed over.
  const tried = burst.map((r) => (r.upstream ?? '').split(', '));
  const burstUpstreams = new Set(tried.map((t) => t.at(-1)));
  const failovers = tried.filter((t) => t.length > 1).length;
  check(burstUpstreams.size >= EXPECT_REPLICAS, `burst answered by ${burstUpstreams.size} replicas; ${failovers} requests failed over to another replica`);

  // 3. SSE through the proxy arrives unbuffered.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  let first = '';
  try {
    const res = await fetch(`${PROXY_URL}/queue/stream?token=${encodeURIComponent(sequential.at(-1).queueToken)}`, { signal: ctrl.signal });
    const reader = res.body.getReader();
    first = new TextDecoder().decode((await reader.read()).value);
    ctrl.abort();
  } catch { /* aborted or timed out */ }
  clearTimeout(timer);
  check(first.startsWith('data: '), 'SSE /queue/stream delivers its first event through the proxy within 3s');
} catch (err) {
  check(false, err.message);
} finally {
  try {
    const keys = await redis.keys(`${tag}:*`);
    if (keys.length) await redis.del(...keys);
  } catch { /* Redis unreachable; nothing to clean */ }
  redis.disconnect();
}

console.log(failed ? '\nFIFO check FAILED' : '\nFIFO check passed');
process.exit(failed ? 1 : 0);
