import { createApp, log } from '@flashgate/common';
import { AdmissionGuard, GatewayError } from './guard.js';

const SERVICE = 'gateway';

/**
 * Build the gateway HTTP app: the only way into booking (the edge proxy sends /bookings here).
 * Reserve needs a valid, single-use admission token; pay and status use the holdId and are passed straight through.
 * Separate from index.js so tests can inject Redis and point at a stub booking service.
 * @param {{ redis: import('ioredis').Redis, secret: string, bookingUrl: string, bookingTimeoutMs?: number }} deps
 */
export function buildApp({ redis, secret, bookingUrl, bookingTimeoutMs = 5000 }) {
  const { app, registry, client } = createApp(SERVICE);
  const guard = new AdmissionGuard(redis, { secret });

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
      if (err instanceof GatewayError) return res.status(err.status).json({ error: err.code, message: err.message });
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

  const idempotencyHeader = (req) => (req.get('Idempotency-Key') ? { 'Idempotency-Key': req.get('Idempotency-Key') } : {});

  app.post('/bookings/reserve', handle(async (req, res) => {
    let result;
    try {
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
    await forward(req, res, '/bookings/reserve', {
      ...idempotencyHeader(req),
      'X-Admission-Jti': result.claims.jti,
      'X-Admission-Seq': String(result.claims.seq),
    });
  }));

  app.post('/bookings/:holdId/pay', handle(async (req, res) => {
    await forward(req, res, `/bookings/${encodeURIComponent(req.params.holdId)}/pay`, idempotencyHeader(req));
  }));

  app.get('/bookings/:holdId', handle(async (req, res) => {
    await forward(req, res, `/bookings/${encodeURIComponent(req.params.holdId)}`);
  }));

  return { app, guard };
}
