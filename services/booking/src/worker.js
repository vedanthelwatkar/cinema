'use strict';
// Booking background worker (docs/architecture.md → Background jobs). Jobs (releaseExpiredHolds,
// reconcilePayments, sendEmails, purgeIdempotencyKeys) are registered as their weeks land; each
// runs under sp_getapplock so only one instance executes it.
const { loadConfig } = require('./config');
const { configureLogger } = require('@cbp/common/logger');

let env;
try {
  env = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const logger = configureLogger(env, 'booking-worker');
const jobs = [];
if (!jobs.length) {
  logger.info('no background jobs registered yet');
  process.exit(0);
}
