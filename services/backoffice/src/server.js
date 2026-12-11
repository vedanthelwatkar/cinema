'use strict';
const { loadConfig } = require('./config');
const { configureLogger } = require('@cbp/common/logger');
const { initDb, closeDb, assertDatabase } = require('@cbp/db');
const { startServer } = require('@cbp/common/http/startServer');
const { createApp } = require('./app');
const { configureHashPool, closeHashPool } = require('@cbp/common/auth/hashPool');
const { dummyHash } = require('@cbp/common/auth/passwords');

let env;
try {
  env = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const logger = configureLogger(env, 'backoffice');
initDb(env, { logger });
// bcrypt off the event loop (A42); the unknown-account stand-in hash is made now, not on the
// first failed login.
configureHashPool({ threads: env.BCRYPT_THREADS, maxQueue: env.BCRYPT_MAX_QUEUE });
dummyHash(env.BCRYPT_COST).catch((err) => logger.warn('dummy hash warm-up failed', { err }));
const app = createApp(env);
// A SQL_* collation (A4.3) or a bypass-capable app login (A4.1) stops a production boot;
// elsewhere they are only logged.
assertDatabase({ strict: env.NODE_ENV === 'production' }).then(
  () =>
    startServer({
      app,
      env,
      logger,
      onShutdown: async () => {
        await app.locals.drain(); // queued forgot-password work (A55)
        await closeHashPool();
        await closeDb();
      },
    }),
  (err) => {
    logger.error('refusing to start', { err: err.message });
    process.exit(1);
  },
);
