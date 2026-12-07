import {
  createApp, log, DEFAULT_SESSION_SECRET, sessionFromRequest, sessionCookie, clearSessionCookie, normalizeEmail, userIdForEmail,
} from '@flashgate/common';
import { AdmissionGuard, GatewayError } from './guard.js';
import { AuthService, EMAIL } from './auth.js';
import { consoleMailer } from './mailer.js';

const SERVICE = 'gateway';

/**
 * Build the gateway HTTP app: the only way into booking (the edge proxy sends /bookings here), and the home of
 * passwordless sign-in (/auth/*, #77).
 * Reserve needs a valid, single-use admission token; pay and status use the holdId and are passed straight through.
 * Separate from index.js so tests can inject Redis, a fake mailer and a stub booking service.
 * @param {{ redis: import('ioredis').Redis, secret: string, bookingUrl: string, bookingTimeoutMs?: number,
 *           sessionSecret?: string, sessionTtlSeconds?: number, cookieSecure?: boolean, mailer?: object,
 *           devCodes?: boolean, authLimits?: object, authRequired?: boolean }} deps
 */
export function buildApp({
  redis, secret, bookingUrl, bookingTimeoutMs = 5000, authRequired = false,
  sessionSecret = DEFAULT_SESSION_SECRET, sessionTtlSeconds = 43200, cookieSecure = false,
  mailer = consoleMailer(), devCodes = false, authLimits,
}) {
  const { app, registry, client } = createApp(SERVICE);
  // Requests arrive through the edge proxy (and Caddy on AWS), all on private addresses. Trusting only those
  // makes req.ip the real client for the per-IP limit, and a client cannot fake it with its own X-Forwarded-For.
  app.set('trust proxy', 'loopback, linklocal, uniquelocal');
  const guard = new AdmissionGuard(redis, { secret });
  const auth = new AuthService(redis, { secret: sessionSecret, mailer, devCodes, limits: authLimits, sessionTtlSeconds });
  const sessionOf = (req) => sessionFromRequest(req, { secret: sessionSecret });

  const authRequests = new client.Counter({
    name: 'gateway_auth_requests_total',
    help: 'Sign-in requests by step (code, verify) and outcome (sent, signed_in, rate_limited, invalid_code, ...)',
    labelNames: ['step', 'outcome'],
    registers: [registry],
  });

  const checks = new client.Counter({
    name: 'gateway_admission_checks_total',
    help: 'Reserve requests by token check outcome (admitted, retry, invalid_token, token_already_used, ...)',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const upstreamErrors = new client.Counter({
    name: 'gateway_upstream_errors_total',
    help: 'Calls to booking that got no response',
    labelNames: ['reason'],
    registers: [registry],
  });

  const handle = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof GatewayError) {
        if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      log(SERVICE, 'error', 'unhandled', { message: err.message });
      if (!res.headersSent) res.status(500).json({ error: 'internal_error' });
    }
  };

  /** Send the request on to booking and copy its status and body back. */
  async function forward(req, res, path, headers = {}) {
    let upstream;
    let body;
    try {
      upstream = await fetch(bookingUrl + path, {
        method: req.method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: req.method === 'GET' ? undefined : JSON.stringify(req.body ?? {}),
        signal: AbortSignal.timeout(bookingTimeoutMs),
      });
      body = Buffer.from(await upstream.arrayBuffer());
    } catch (err) {
      const reason = err.name === 'TimeoutError' ? 'timeout' : 'unavailable';
      upstreamErrors.inc({ reason });
      log(SERVICE, 'error', 'booking call failed', { path, reason, message: err.message });
      return res.status(reason === 'timeout' ? 504 : 502).json({ error: `booking_${reason}` });
    }
    const type = upstream.headers.get('content-type');
    if (type) res.set('Content-Type', type);
    res.status(upstream.status).send(body);
  }

  /** Run one sign-in step and count how it ended. */
  const counted = (step, okOutcome, fn) => handle(async (req, res) => {
    try {
      await fn(req, res);
      authRequests.inc({ step, outcome: okOutcome });
    } catch (err) {
      authRequests.inc({ step, outcome: err instanceof GatewayError ? err.code : 'error' });
      throw err;
    }
  });

  app.post('/auth/code', counted('code', 'sent', async (req, res) => {
    res.status(202).json(await auth.requestCode(req.body?.email, req.ip));
  }));

  // Only JSON bodies are read (express.json), so a form on another site cannot post a code here, and a
  // cross-site fetch with JSON needs a CORS preflight this service never approves.
  app.post('/auth/verify', counted('verify', 'signed_in', async (req, res) => {
    const { userId, email, token } = await auth.verifyCode(req.body?.email, req.body?.code);
    res.set('Cache-Control', 'no-store');
    res.set('Set-Cookie', sessionCookie(token, { ttlSeconds: sessionTtlSeconds, secure: cookieSecure }));
    res.json({ userId, email });
  }));

  app.get('/auth/me', (req, res) => {
    const session = sessionOf(req);
    res.set('Cache-Control', 'no-store');
    if (!session) return res.status(401).json({ error: 'not_signed_in' });
    res.json({ userId: session.sub, email: session.email });
  });

  app.post('/auth/logout', (req, res) => {
    res.set('Set-Cookie', clearSessionCookie({ secure: cookieSecure }));
    res.status(204).end();
  });

  const idempotencyHeader = (req) => (req.get('Idempotency-Key') ? { 'Idempotency-Key': req.get('Idempotency-Key') } : {});

  /**
   * Who is booking (contracts/session.md): the signed-in user when there is a session. With AUTH_REQUIRED a
   * request without one stops here with 401, before the admission token is looked at, so it is not burned.
   * Returns the X-User-Id header for booking, which trusts it because only the gateway can reach booking.
   */
  function bookingUser(req) {
    const session = sessionOf(req);
    if (!session) {
      if (authRequired) throw new GatewayError(401, 'sign_in_required', 'sign in first');
      return {};
    }
    return { 'X-User-Id': session.sub };
  }

  app.post('/bookings/reserve', handle(async (req, res) => {
    let result;
    let user;
    try {
      user = bookingUser(req);
      // The signed-in user replaces whatever userId the body names, so the token's sub must be that user
      // (403 wrong_user_or_event otherwise): a token copied from someone else is useless.
      if (user['X-User-Id'] && req.body && typeof req.body === 'object') req.body = { ...req.body, userId: user['X-User-Id'] };
      result = await guard.check({
        authorization: req.get('Authorization'),
        idempotencyKey: req.get('Idempotency-Key'),
        body: req.body,
      });
    } catch (err) {
      checks.inc({ outcome: err instanceof GatewayError ? err.code : 'error' });
      throw err;
    }
    checks.inc({ outcome: result.retry ? 'retry' : 'admitted' });
    // Booking trusts these: only the gateway can reach it. seq lets booking record admission order (FIFO proof).
    // The queue token goes into booking-created so the saga can free the admission slot when the booking ends (#117).
    await forward(req, res, '/bookings/reserve', {
      ...idempotencyHeader(req),
      ...user,
      'X-Admission-Jti': result.claims.jti,
      'X-Admission-Seq': String(result.claims.seq),
      ...(typeof result.claims.qt === 'string' ? { 'X-Admission-Queue-Token': result.claims.qt } : {}),
    });
  }));

  // My tickets and face-value transfer (#145). Both always need a session. Registered before GET /bookings/:holdId,
  // which would otherwise take "tickets" for a hold id.
  app.get('/bookings/tickets', handle(async (req, res) => {
    const session = sessionOf(req);
    if (!session) throw new GatewayError(401, 'sign_in_required', 'sign in to see your tickets');
    res.set('Cache-Control', 'no-store');
    await forward(req, res, '/tickets', { 'X-User-Id': session.sub });
  }));

  // { toEmail, priceCents? }: the recipient is named by email, and gets the ticket under that email's user id, so they
  // see it once they sign in with it. The email goes no further than here.
  app.post('/bookings/tickets/:ticketId/transfer', handle(async (req, res) => {
    const session = sessionOf(req);
    if (!session) throw new GatewayError(401, 'sign_in_required', 'sign in to transfer a ticket');
    const toEmail = normalizeEmail(req.body?.toEmail);
    if (toEmail.length > 254 || !EMAIL.test(toEmail)) throw new GatewayError(400, 'bad_request', 'toEmail must be an email address');
    const toUserId = userIdForEmail(toEmail);
    if (toUserId === session.sub) throw new GatewayError(422, 'same_owner', 'you already hold this ticket');
    req.body = { toUserId, priceCents: req.body?.priceCents };
    await forward(req, res, `/tickets/${encodeURIComponent(req.params.ticketId)}/transfer`, { 'X-User-Id': session.sub });
  }));

  app.post('/bookings/:holdId/pay', handle(async (req, res) => {
    const user = bookingUser(req);
    await forward(req, res, `/bookings/${encodeURIComponent(req.params.holdId)}/pay`, { ...idempotencyHeader(req), ...user });
  }));

  app.get('/bookings/:holdId', handle(async (req, res) => {
    const user = bookingUser(req);
    await forward(req, res, `/bookings/${encodeURIComponent(req.params.holdId)}`, user);
  }));

  // Rotating ticket codes (#145). Always needs a session, even without AUTH_REQUIRED: only the owner gets the codes.
  app.get('/bookings/:holdId/tickets', handle(async (req, res) => {
    const session = sessionOf(req);
    if (!session) throw new GatewayError(401, 'sign_in_required', 'sign in to see your tickets');
    res.set('Cache-Control', 'no-store');
    await forward(req, res, `/bookings/${encodeURIComponent(req.params.holdId)}/tickets`, { 'X-User-Id': session.sub });
  }));

  // Door check (#145): no session; the scanner's X-Door-Key goes to booking, which holds the key and checks it.
  app.post('/bookings/check-in', handle(async (req, res) => {
    const doorKey = req.get('X-Door-Key');
    await forward(req, res, '/bookings/check-in', doorKey ? { 'X-Door-Key': doorKey } : {});
  }));

  return { app, guard, auth };
}
