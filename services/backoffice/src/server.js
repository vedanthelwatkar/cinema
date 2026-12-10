'use strict';
const { loadConfig } = require('./config');
const { configureLogger } = require('@cbp/common/logger');
const { initDb, closeDb, assertCollation } = require('@cbp/db');
const { startServer } = require('@cbp/common/http/startServer');
const { createApp } = require('./app');

let env;
try {
  env = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const logger = configureLogger(env, 'backoffice');
initDb(env, { logger });
const app = createApp(env);
// A SQL_* collation stops a production boot (A4.3); elsewhere it is only logged.
assertCollation({ strict: env.NODE_ENV === 'production' }).then(
  () => startServer({ app, env, logger, onShutdown: closeDb }),
  (err) => {
    logger.error('refusing to start', { err: err.message });
    process.exit(1);
  },
);
