import { log, normalizeEmail } from '@flashgate/common';
import { GatewayError } from './guard.js';

const SERVICE = 'gateway';

/**
 * Admin routes (#169). An admin is a signed-in user (passwordless code, #77) whose email is in ADMIN_EMAILS.
 * There is no separate admin login. /admin/* always needs a session, even when AUTH_REQUIRED is off.
 */

/** "a@x.com, B@y.com" -> Set { 'a@x.com', 'b@y.com' } */
export function parseAdminEmails(value = '') {
  return new Set(String(value).split(',').map(normalizeEmail).filter(Boolean));
}

export const isAdmin = (session, adminEmails) => Boolean(session?.email) && adminEmails.has(normalizeEmail(session.email));

async function call(url, body, timeoutMs) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * POST /admin/events: inventory saves the event and its seats in one transaction, then the projector adds it to
 * the read model (events:list + seat counts) so it is listed and joinable straight away.
 */
export function registerAdminRoutes(app, { handle, sessionOf, adminEmails, inventoryUrl, projectorUrl, timeoutMs = 10000 }) {
  function requireAdmin(req) {
    const session = sessionOf(req);
    if (!session) throw new GatewayError(401, 'sign_in_required', 'sign in first');
    if (!isAdmin(session, adminEmails)) throw new GatewayError(403, 'forbidden', 'admins only');
    return session;
  }

  app.post('/admin/events', handle(async (req, res) => {
    const session = requireAdmin(req);
    let created;
    try {
      created = await call(`${inventoryUrl}/inventory/events`, req.body, timeoutMs);
    } catch (err) {
      log(SERVICE, 'error', 'inventory call failed', { message: err.message });
      throw new GatewayError(502, 'inventory_unavailable', 'could not reach inventory');
    }
    if (created.status !== 201) {
      return res.status(created.status).json(created.body ?? { error: 'internal_error' });
    }
    const event = created.body;
    log(SERVICE, 'info', 'admin created event', { eventId: event.id, by: session.sub });

    // The event is saved. If the read model refresh fails, say so: restarting the projector also picks it up.
    let listed = false;
    try {
      const refreshed = await call(`${projectorUrl}/read-model/events/${encodeURIComponent(event.id)}/refresh`, {}, timeoutMs);
      listed = refreshed.status === 200;
      if (!listed) log(SERVICE, 'warn', 'read model refresh failed', { eventId: event.id, status: refreshed.status });
    } catch (err) {
      log(SERVICE, 'warn', 'read model refresh failed', { eventId: event.id, message: err.message });
    }
    res.status(201).json({ ...event, listed });
  }));
}
