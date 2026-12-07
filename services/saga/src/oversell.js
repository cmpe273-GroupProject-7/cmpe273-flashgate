// Oversell check for Prometheus (#118). The definition of "oversold" is the sale dashboard's Postgres view
// `grafana.oversell` (infra/postgres/grafana-readonly.sql): seats on a CONFIRMED booking that are not SOLD to that
// booking, plus seats sold beyond capacity. Reading the view, not a copy of its SQL, keeps the dashboard panel and the
// alert on one definition.
//
// The view is created by the one-shot grafana-db-init service, not by contracts/db/schema.sql, so it can be missing
// for a moment at startup (and in CI). Then the check reports "not checked" (ok = false, no per-event values), never
// a 0 that would read as "checked, all fine".

const VIEW_RE = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

/**
 * @param {{ pool: { query: Function }, view?: string, cacheMs?: number, now?: () => number,
 *           log?: (level: string, msg: string, extra?: object) => void, warnEveryMs?: number }} deps
 * @returns {{ read: () => Promise<{ ok: boolean, events: { eventId: string, oversold: number }[] }> }}
 *   `read()` runs the query at most once per `cacheMs`; Prometheus scrapes every few seconds and every saga copy is
 *   scraped, so the view (a scan of confirmed bookings) is not run on each scrape.
 */
export function createOversellCheck({
  pool, view = 'grafana.oversell', cacheMs = 30_000, now = Date.now, log = () => {}, warnEveryMs = 5 * 60_000,
}) {
  if (!VIEW_RE.test(view)) throw new Error(`bad oversell view name ${view}`);
  let cached = null; // { at, result }
  let pending = null;
  let warnedAt = -Infinity;

  async function query() {
    try {
      const { rows } = await pool.query(`SELECT event_id, oversold::int AS oversold FROM ${view}`);
      return { ok: true, events: rows.map((r) => ({ eventId: r.event_id, oversold: r.oversold })) };
    } catch (err) {
      if (now() - warnedAt >= warnEveryMs) {
        warnedAt = now();
        log('warn', 'oversell check not run', {
          view, error: err.message, missingView: err.code === '42P01', // undefined_table: grafana-db-init not run yet
        });
      }
      return { ok: false, events: [] };
    }
  }

  return {
    async read() {
      if (cached && now() - cached.at < cacheMs) return cached.result;
      // Two scrapes at once share one query.
      pending ??= query().then((result) => {
        cached = { at: now(), result };
        pending = null;
        return result;
      });
      return pending;
    },
  };
}
