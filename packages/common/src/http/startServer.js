'use strict';
// One way to start a service (docs/architecture.md → Running the services):
// - requestTimeout from env (bounded under the idempotency abandon threshold, env.js);
// - headersTimeout never above it (Node's default 60 s would outlast a shorter request timeout);
// - keepAliveTimeout 65 s, above the 60 s idle timeout of common reverse proxies (nginx, IIS
//   ARR), so the proxy closes idle connections first and never reuses one we just closed (502s);
// - SIGTERM / SIGINT: stop accepting connections, let in-flight requests finish, close idle
//   keep-alive sockets, then run onShutdown (closeDb) and exit 0. After graceMs it exits 1;
// - server.shutdown(reason, { failed: true }) does the same and always exits 1 (bootService's fatal errors).

const KEEP_ALIVE_MS = 65000;
const HEADERS_MS = 60000;
const IDLE_SWEEP_MS = 100;

/**
 * @param {{ app: import('express').Express, env: { PORT: number, HOST?: string, HTTP_REQUEST_TIMEOUT_MS: number },
 *   logger: { info: Function, error: Function }, onShutdown?: () => Promise<void>,
 *   proc?: NodeJS.Process, graceMs?: number }} opts  proc and graceMs: tests only
 * @returns {import('node:http').Server & { shutdown: (reason: string, opts?: { failed?: boolean }) => void }}
 */
function startServer({ app, env, logger, onShutdown = async () => {}, proc = process, graceMs = 15000 }) {
  // HOST (env.js): production listens on this machine only, behind the reverse proxy.
  const server = app.listen({ port: env.PORT, ...(env.HOST ? { host: env.HOST } : {}) }, (err) => {
    // Express 5 also calls this for a listen error, e.g. the port is already in use.
    if (err) {
      logger.error('could not listen', { port: env.PORT, ...(env.HOST ? { host: env.HOST } : {}), err });
      proc.exit(1);
      return;
    }
    logger.info('listening', { port: server.address().port });
  });
  server.requestTimeout = env.HTTP_REQUEST_TIMEOUT_MS;
  server.headersTimeout = Math.min(HEADERS_MS, env.HTTP_REQUEST_TIMEOUT_MS);
  server.keepAliveTimeout = KEEP_ALIVE_MS;

  let stopping = false;
  let exitCode = 0;
  function shutdown(signal, { failed = false } = {}) {
    // Set at once: the code also holds if nothing is left to run before proc.exit.
    if (failed) proc.exitCode = exitCode = 1;
    if (stopping) return;
    stopping = true;
    logger.info('shutting down', { signal });
    const force = setTimeout(() => {
      logger.error('shutdown grace period over; exiting with requests still open', { graceMs });
      proc.exit(1);
    }, graceMs);
    force.unref();
    server.close(async (err) => {
      try {
        if (err) logger.error('server close failed', { err });
        await onShutdown();
        clearTimeout(force);
        proc.exit(err ? 1 : exitCode);
      } catch (e) {
        logger.error('shutdown failed', { err: e });
        proc.exit(1);
      }
    });
    // Idle keep-alive sockets would otherwise hold close() open for up to keepAliveTimeout. Again
    // and again: a socket that is answering a request now goes idle only afterwards (D87).
    server.closeIdleConnections();
    setInterval(() => server.closeIdleConnections(), IDLE_SWEEP_MS).unref();
  }
  proc.on('SIGTERM', () => shutdown('SIGTERM'));
  proc.on('SIGINT', () => shutdown('SIGINT'));
  return Object.assign(server, { shutdown });
}

module.exports = { startServer, KEEP_ALIVE_MS };
