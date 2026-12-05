// See and replay messages a consumer parked in a DLQ (runbook: docs/runbooks/dlq.md).
// It lives in packages/common, which every service image includes, so on a server it runs inside any consumer
// container with that container's own DATABASE_URL and KAFKA_BROKERS:
//   docker exec infra-saga-1 node packages/common/scripts/dlq.mjs list --consumer saga
// On a laptop with the compose stack: npm run dlq -- <command> (from the repo root).
//
//   npm run dlq -- list [--consumer saga]
//   npm run dlq -- replay --consumer saga --event-id <uuid> [--event-id <uuid> ...] [--dry-run]
//   npm run dlq -- replay --consumer saga --all [--dry-run]
//   (--topic <name> reads only that topic's DLQ; by default the topics come from the outbox rows of the events)
//
// Replay sends the original message back to its topic. Safe to repeat: consumers drop eventIds they already handled.
// Fix the cause first, or the message just fails again and is parked again.
// Env: DATABASE_URL, KAFKA_BROKERS (defaults: the local compose stack).
import { createKafka, createPool, listDlq, replayDlq } from '../src/index.js';

const [cmd, ...rest] = process.argv.slice(2);
const opt = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const many = (name) => rest.flatMap((a, i) => (a === `--${name}` ? [rest[i + 1]] : [])).filter(Boolean);
const flag = (name) => rest.includes(`--${name}`);

const pool = createPool();
try {
  if (cmd === 'list') {
    const rows = await listDlq(pool, { consumer: opt('consumer'), limit: Number(opt('limit') ?? 100) });
    if (rows.length === 0) console.log('The DLQ is empty for', opt('consumer') ?? 'all consumers');
    const by = {};
    for (const r of rows) by[r.consumer] = (by[r.consumer] ?? 0) + 1;
    for (const [c, n] of Object.entries(by)) console.log(`${c}: ${n} parked${n === Number(opt('limit') ?? 100) ? ' (or more; raise --limit)' : ''}`);
    for (const r of rows) {
      console.log(`${r.dlq_at.toISOString()}  ${r.consumer.padEnd(12)} ${r.event_id}  ${(r.topic ?? '?').padEnd(18)} key=${r.key ?? '?'}  tries=${r.attempts}  ${String(r.last_error ?? '').slice(0, 90)}`);
    }
  } else if (cmd === 'replay') {
    const consumer = opt('consumer');
    const eventIds = many('event-id');
    if (!consumer || (!flag('all') && eventIds.length === 0)) throw new Error('usage: npm run dlq -- replay --consumer <name> (--event-id <id> ... | --all) [--dry-run]');
    const kafka = createKafka('dlq-replay');
    const res = await replayDlq({ kafka, pool, consumer, eventIds, all: flag('all'), topics: many('topic').length ? many('topic') : undefined, dryRun: flag('dry-run'), log: (l, m, x) => console.log(m, JSON.stringify(x)) });
    if (flag('dry-run')) console.log(`dry run: would replay ${res.wouldReplay.length}`, res.wouldReplay.map((r) => `${r.eventId} -> ${r.topic}`));
    else console.log(`replayed ${res.replayed.length}`);
    if (res.notFound.length) console.log(`not found (not parked by ${consumer}, or no longer in the DLQ topic): ${res.notFound.join(', ')}`);
  } else {
    console.log('usage: npm run dlq -- list [--consumer <name>] | replay --consumer <name> (--event-id <id> ... | --all) [--dry-run]');
    process.exitCode = 2;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
