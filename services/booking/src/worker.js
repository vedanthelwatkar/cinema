'use strict';
// Booking background worker: boot only (A73). The jobs and their runner live in src/jobs and are
// unit- and integration-tested there; this file loads config, opens the database and wires
// shutdown. Run: npm run worker -w services/booking.
const { loadConfig } = require('./config');
const { configureLogger } = require('@cbp/common/logger');
const { initDb, closeDb, assertDatabase } = require('@cbp/db');
const { createRunner } = require('./jobs/runner');
const { bookingJobs } = require('./jobs');

let env;
try {
  env = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const logger = configureLogger(env, 'booking-worker');
initDb(env, { logger });
const runner = createRunner({ jobs: bookingJobs(), logger });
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
  await runner.stop();
  await closeDb();
  process.exit(0);
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
