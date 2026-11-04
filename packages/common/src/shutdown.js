/**
 * Graceful shutdown for services that hold Kafka/DB clients (X4). Same as `start()`, except that on
 * SIGTERM/SIGINT it awaits `cleanup()` before exiting, so a consumer finishes and commits its current message
 * and leaves its group instead of being cut off:
 *
 *   startWithCleanup(app, SERVICE, PORT, async () => { await consumer.disconnect(); await pool.end(); });
 *
 * SHUTDOWN_TIMEOUT_MS (default 10s) is a backstop: a cleanup that hangs exits with code 1.
 * @returns {import('node:http').Server}
 */
export function startWithCleanup(app, serviceName, port, cleanup) {
  const log = (level, msg, extra = {}) =>
    console.log(JSON.stringify({ ts: new Date().toISOString(), service: serviceName, level, msg, ...extra }));

  const server = app.listen(port, () => log('info', 'listening', { port }));
  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    log('info', 'shutting down', { signal });
    setTimeout(() => process.exit(1), Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 10000));
    const closed = new Promise((resolve) => server.close(resolve));
    try {
      await cleanup();
    } catch (err) {
      log('error', 'shutdown cleanup failed', { message: err.message });
    }
    await closed;
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return server;
}
