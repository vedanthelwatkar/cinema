'use strict';
// Back-office background worker: boot only (A73). The jobs live in src/jobs and are unit- and
// integration-tested there (their runner: @cbp/common/jobs); this file loads config, opens the
// database and wires shutdown. Run: npm run worker -w services/backoffice.
const { loadConfig } = require('./config');
const { configureLogger } = require('@cbp/common/logger');
const { initDb, closeDb, assertDatabase } = require('@cbp/db');
const { createRunner } = require('@cbp/common/jobs');
const { backofficeJobs } = require('./jobs');

let env;
try {
  env = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const logger = configureLogger(env, 'backoffice-worker');
initDb(env, { logger });
const runner = createRunner({ jobs: backofficeJobs(), logger });
// Same database checks as the API (collation, bypass-capable app login).
assertDatabase({ strict: env.NODE_ENV === 'production' }).then(
  () => runner.start(),
  (err) => {
    logger.error('refusing to start', { err: err.message });
    process.exit(1);
  },
);

async function shutdown(signal) {
  logger.info('worker stopping', { signal });
  // Like the services: a run that doesn't end is cut off after 15 s, and its transaction rolls back.
  setTimeout(() => process.exit(1), 15000).unref();
  await runner.stop();
  await closeDb();
  process.exit(0);
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
