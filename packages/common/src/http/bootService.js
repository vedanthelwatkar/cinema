'use strict';
// The one boot sequence of every service: config (a bad variable stops the boot with a clear
// list) → logger → database pools → app → database checks → listen → background jobs (D127). On shutdown the jobs
// end first, then the pools close. An error nobody caught, at any point after the config, is logged and
// stops the service the same way, with exit code 1: its state can no longer be trusted.
const { initDb, closeDb, assertDatabase } = require('@cbp/db');
const { configureLogger } = require('../logger');
const { createRunner } = require('../jobs');
const { startServer } = require('./startServer');

/**
 * @param {{ name: string, loadConfig: () => object, createApp: (env: object) => import('express').Express,
 *   jobs?: (env: object) => { name: string, intervalMs: number, run: () => Promise<object> }[],
 *   beforeApp?: (env: object, logger: object) => void,
 *   onShutdown?: (app: import('express').Express) => Promise<void> }} service
 *   jobs: run on their interval while the service listens; beforeApp: set-up that needs the config; onShutdown: runs before the pools close
 * @param {NodeJS.Process} [proc] tests only: the real one would get handlers for the whole test run
 */
async function bootService(
  { name, loadConfig, createApp, jobs = () => [], beforeApp, onShutdown },
  proc = process,
) {
  let env;
  try {
    env = loadConfig();
  } catch (err) {
    console.error(err.message);
    proc.exit(1);
    return;
  }
  const logger = configureLogger(env, name);
  let server;
  const fatal = (kind) => (err) => {
    logger.error('fatal error, stopping', { kind, err });
    if (server) server.shutdown(kind, { failed: true });
    else proc.exit(1);
  };
  proc.on('uncaughtException', fatal('uncaughtException'));
  proc.on('unhandledRejection', fatal('unhandledRejection'));
  initDb(env, { logger });
  if (beforeApp) beforeApp(env, logger);
  const app = createApp(env);
  try {
    // A SQL_* collation (A4.3) or a bypass-capable app login (A4.1) stops a production boot;
    // elsewhere they are only logged.
    await assertDatabase({ strict: env.NODE_ENV === 'production' });
  } catch (err) {
    logger.error('refusing to start', { err: err.message });
    proc.exit(1);
    return;
  }
  const runner = createRunner({ jobs: jobs(env), logger });
  server = startServer({
    proc,
    app,
    env,
    logger,
    onShutdown: async () => {
      await runner.stop();
      if (onShutdown) await onShutdown(app);
      await closeDb();
    },
  });
  // Not before: a second copy that finds the port taken stops at once and must not begin any job.
  server.once('listening', () => runner.start());
}

module.exports = { bootService };
