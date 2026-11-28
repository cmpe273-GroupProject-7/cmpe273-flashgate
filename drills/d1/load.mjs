// D1 drill load (#40): a flash-sale crowd joins the waiting room through the proxy while one ingress replica is
// killed, then checks that FIFO still holds. drills/d1/drill.sh runs this; results: drills/d1/README.md.
//
// Each simulated user behaves like the React waiting room (frontend/src/WaitingRoom.jsx): join, open the SSE
// stream, and if the stream drops, fall back to polling /queue/status with the same token.
//
// Env: PROXY_URL (http://localhost:8080), REDIS_URL (redis://localhost:6379), USERS (2000), JOIN_SECONDS (20),
//      KILL_AFTER_SECONDS (8), KILL_CMD (shell command that kills the replica), KILLED_ADDR (its ip:port as nginx
//      reports it in X-Upstream), WATCH_SECONDS (12, how long users keep waiting after the last join), D1_LOGS.
import { Redis } from 'ioredis';
import { exec } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { promisify } from 'node:util';

const PROXY_URL = process.env.PROXY_URL ?? 'http://localhost:8080';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const USERS = Number(process.env.USERS ?? 2000);
const JOIN_SECONDS = Number(process.env.JOIN_SECONDS ?? 20);
const KILL_AFTER = Number(process.env.KILL_AFTER_SECONDS ?? 8);
const KILL_CMD = process.env.KILL_CMD ?? '';
const KILLED_ADDR = process.env.KILLED_ADDR ?? '';
const WATCH_SECONDS = Number(process.env.WATCH_SECONDS ?? 12);
const LOGS = process.env.D1_LOGS ?? '';

const eventId = `d1-${Date.now()}-${randomBytes(2).toString('hex')}`;
const tag = `{evt:${eventId}}`;
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, retryStrategy: () => null });
redis.on('error', () => {});
const t0 = performance.now();
const now = () => performance.now() - t0; // ms since start
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const stopAt = JOIN_SECONDS * 1000 + WATCH_SECONDS * 1000;
let killAt = Infinity;
let killDoneAt = Infinity;

let failed = false;
function check(ok, msg) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!ok) failed = true;
}

async function join(userId) {
  const res = await fetch(`${PROXY_URL}/queue/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventId, userId }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { ...(await res.json()), upstream: res.headers.get('x-upstream') ?? '' };
}

// Read one SSE stream until it ends. Returns how it ended: 'final' (ADMITTED/EXPIRED sent), 'stop', or 'cut'.
async function readStream(u, signal) {
  let res;
  try {
    res = await fetch(`${PROXY_URL}/queue/stream?token=${encodeURIComponent(u.token)}`, { signal });
  } catch { return signal.aborted ? 'stop' : 'cut'; }
  if (!res.ok) return 'cut';
  u.streamUpstream = res.headers.get('x-upstream') ?? '';
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (line.startsWith('data: ')) see(u, JSON.parse(line.slice(6)), 'stream');
      }
    }
  } catch { return signal.aborted ? 'stop' : 'cut'; }
  return u.final ? 'final' : 'cut';
}

function see(u, s, via) {
  u.updates.push({ t: Math.round(now()), via, state: s.state, position: s.position ?? null });
  if (s.state !== 'WAITING') u.final = s.state;
}

async function user(i) {
  const u = { userId: `d1-user-${i}`, updates: [], attempts: 0, cutAt: null };
  await sleep((i / USERS) * JOIN_SECONDS * 1000 - now());
  u.sentAt = now();
  // Same retry policy as joinQueue in frontend/src/api.js: join is idempotent, so retry 502/503/504 and drops.
  const delays = [300, 1000, 2000];
  while (!u.token && u.attempts <= delays.length) {
    u.attempts++;
    try {
      const r = await join(u.userId);
      Object.assign(u, { token: r.queueToken, joinPosition: r.position, joinUpstream: r.upstream });
    } catch (err) {
      u.joinError = err.message;
      if (!/HTTP 50[234]|fetch failed/.test(err.message)) break; // a 4xx would be a bug, not the crash
      await sleep(delays[u.attempts - 1] ?? 0);
    }
  }
  u.recvAt = now();
  if (!u.token) return u;

  // Wait like the browser: SSE first, polling after a drop, until admitted or the drill ends.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), stopAt - now());
  const how = await readStream(u, ctrl.signal);
  if (how === 'cut') {
    u.cutAt = now();
    while (!u.final && now() < stopAt) {
      try {
        const res = await fetch(`${PROXY_URL}/queue/status?token=${encodeURIComponent(u.token)}`);
        if (res.ok) {
          const s = await res.json();
          see(u, s, 'poll');
          u.pollUpstream ??= res.headers.get('x-upstream');
        } else u.pollErrors = (u.pollErrors ?? 0) + 1;
      } catch { u.pollErrors = (u.pollErrors ?? 0) + 1; }
      await sleep(1000);
    }
  }
  clearTimeout(timer);
  return u;
}

async function seqOf(token) {
  const score = await redis.zscore(`${tag}:queue`, token);
  if (score !== null) return Number(score);
  const jwt = await redis.hget(`${tag}:admitted`, token);
  if (!jwt) return null;
  return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url')).seq;
}

const last = (s) => s.split(', ').at(-1);

try {
  await redis.ping();
  console.log(`  event ${eventId}: ${USERS} users over ${JOIN_SECONDS}s, kill at ${KILL_AFTER}s (${KILLED_ADDR || 'no kill'})`);
  if (KILL_CMD) {
    setTimeout(async () => {
      killAt = now();
      const { stdout } = await promisify(exec)(KILL_CMD).catch((e) => ({ stdout: `kill failed: ${e.message}` }));
      killDoneAt = now();
      console.log(`  t=${(killAt / 1000).toFixed(1)}s ${KILL_CMD} -> ${stdout.trim()} (${Math.round(killDoneAt - killAt)} ms)`);
    }, KILL_AFTER * 1000);
  }
  const progress = setInterval(async () => {
    const depth = await redis.zcard(`${tag}:queue`).catch(() => '?');
    const admitted = await redis.hlen(`${tag}:admitted`).catch(() => '?');
    console.log(`  t=${(now() / 1000).toFixed(0)}s queue=${depth} admitted=${admitted}`);
  }, 5000);
  const users = await Promise.all(Array.from({ length: USERS }, (_, i) => user(i)));
  clearInterval(progress);

  const joined = users.filter((u) => u.token);
  for (const u of joined) u.seq = await seqOf(u.token);

  console.log('== results');
  const byReplica = (list, pick) => {
    const m = {};
    for (const u of list) { const k = last(pick(u) ?? ''); m[k] = (m[k] ?? 0) + 1; }
    return Object.entries(m).sort().map(([k, v]) => `${k}=${v}`).join(' ');
  };
  const before = joined.filter((u) => u.recvAt < killAt);
  const after = joined.filter((u) => u.sentAt > killDoneAt);
  console.log(`  joins answered before the kill: ${byReplica(before, (u) => u.joinUpstream)}`);
  console.log(`  joins answered after the kill:  ${byReplica(after, (u) => u.joinUpstream)}`);
  const failovers = joined.filter((u) => u.joinUpstream.includes(', '));
  console.log(`  joins the proxy retried on another replica: ${failovers.length}` +
    (failovers.length ? ` (${failovers.map((u) => `${u.userId} via ${u.joinUpstream}`).slice(0, 3).join('; ')})` : ''));
  const p = (list, q) => { const v = list.map((u) => u.recvAt - u.sentAt).sort((a, b) => a - b); return v.length ? Math.round(v[Math.min(v.length - 1, Math.floor(q * v.length))]) : '-'; };
  const during = joined.filter((u) => u.sentAt >= killAt - 1000 && u.sentAt <= killDoneAt + 6000);
  console.log(`  join latency p50/p99 ms: before ${p(before, 0.5)}/${p(before, 0.99)}, around the kill ${p(during, 0.5)}/${p(during, 0.99)}, after ${p(after, 0.5)}/${p(after, 0.99)}`);
  const cut = joined.filter((u) => u.cutAt !== null);
  const cutByKill = cut.filter((u) => u.cutAt >= killAt);
  console.log(`  SSE streams open on the killed replica and cut: ${cutByKill.length}; resumed by polling on: ${byReplica(cutByKill, (u) => u.pollUpstream)}`);

  console.log('== checks');
  check(KILL_CMD === '' || (killAt < Infinity && killAt < JOIN_SECONDS * 1000), `the replica was killed mid-sale (t=${(killAt / 1000).toFixed(1)}s of a ${JOIN_SECONDS}s join window)`);
  const lost = users.filter((u) => !u.token);
  check(lost.length === 0, `every user got into the line: ${joined.length}/${USERS}${lost.length ? ` (first error: ${lost[0].joinError})` : ''}`);
  // The proxy retries a join on another replica itself; the rare join it cannot save comes back as a 502 and
  // the browser retries it (frontend/src/api.js). Join is idempotent, so that retry keeps the user's place.
  const retried = users.filter((u) => u.attempts > 1);
  console.log(`  joins the browser had to retry after a 5xx: ${retried.length}${retried.length ? ` (${retried.map((u) => `${u.userId}: ${u.joinError}`).slice(0, 3).join('; ')})` : ''}`);

  const tokens = new Set(joined.map((u) => u.token));
  const seqs = joined.map((u) => u.seq).sort((a, b) => a - b);
  check(tokens.size === joined.length, `one queue token per user (${tokens.size} tokens for ${joined.length} users)`);
  check(seqs.every((s, i) => s === i + 1), `sequence numbers are exactly 1..${joined.length}: no gaps, no duplicates`);

  // FIFO by request order: if A's join returned before B's join was sent, A must be ahead of B.
  const byRecv = [...joined].sort((a, b) => a.recvAt - b.recvAt);
  const bySent = [...joined].sort((a, b) => a.sentAt - b.sentAt);
  let k = 0, maxSeq = 0, maxUser = null, violations = 0, pairsChecked = 0, example = '';
  for (const b of bySent) {
    while (k < byRecv.length && byRecv[k].recvAt < b.sentAt) {
      if (byRecv[k].seq > maxSeq) { maxSeq = byRecv[k].seq; maxUser = byRecv[k]; }
      k++;
    }
    if (k > 0) pairsChecked++;
    if (maxSeq > b.seq) { violations++; example ||= `${maxUser.userId} (seq ${maxSeq}) finished before ${b.userId} (seq ${b.seq}) started`; }
  }
  check(violations === 0, `whoever joined first is ahead in line (${pairsChecked} users checked against everyone who finished joining before them${example ? `; ${example}` : ''})`);
  const joinsAfterOnDead = after.filter((u) => KILLED_ADDR && last(u.joinUpstream) === KILLED_ADDR).length;
  check(after.length > 0 && joinsAfterOnDead === 0, `after the kill no join was answered by the dead replica (${after.length} joins after it)`);

  check(KILL_CMD === '' || cutByKill.length > 0, `the kill cut live waiting-room streams (${cutByKill.length})`);
  const notResumed = cutByKill.filter((u) => !u.updates.some((x) => x.via === 'poll'));
  check(notResumed.length === 0, `every cut user got their status again with the same token (${cutByKill.length - notResumed.length}/${cutByKill.length})`);
  const expired = joined.filter((u) => u.final === 'EXPIRED');
  check(expired.length === 0, `nobody lost their place (EXPIRED: ${expired.length})`);
  const wentBack = joined.filter((u) => {
    const p = u.updates.filter((x) => x.state === 'WAITING').map((x) => x.position);
    return p.some((x, i) => i > 0 && x > p[i - 1]);
  });
  check(wentBack.length === 0, `nobody's position ever went up, before or after the crash (${wentBack.length} did)`);

  const order = await redis.lrange(`${tag}:admission-order`, 0, -1);
  const orderSeqs = await Promise.all(order.map(seqOf));
  check(order.length > 0 && orderSeqs.every((s, i) => s === i + 1), `admission let users in strictly by place in line: ${order.length} admitted, sequence 1..${order.length} in order`);
  const queued = await redis.zcard(`${tag}:queue`);
  const admittedCount = await redis.hlen(`${tag}:admitted`);
  check(queued + admittedCount === joined.length, `every user is still waiting or admitted (${queued} waiting + ${admittedCount} admitted = ${joined.length})`);
  const sawAdmitted = joined.filter((u) => u.final === 'ADMITTED').length;
  console.log(`  users who saw ADMITTED before the drill ended: ${sawAdmitted}`);

  if (LOGS) writeFileSync(`${LOGS}/d1-users.json`, JSON.stringify({ eventId, killAt, killDoneAt, users }, null, 1));
} catch (err) {
  check(false, err.message);
} finally {
  try {
    const keys = await redis.keys(`${tag}:*`);
    if (keys.length) await redis.del(...keys);
  } catch { /* nothing to clean */ }
  redis.disconnect();
}
process.exit(failed ? 1 : 0);
