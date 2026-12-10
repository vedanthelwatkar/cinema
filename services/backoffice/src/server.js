'use strict';
const { loadConfig } = require('./config');
const { configureLogger } = require('@cbp/common/logger');
const { initDb, closeDb, assertDatabase } = require('@cbp/db');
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
// A SQL_* collation (A4.3) or a bypass-capable app login (A4.1) stops a production boot;
// elsewhere they are only logged.
assertDatabase({ strict: env.NODE_ENV === 'production' }).then(
  () => startServer({ app, env, logger, onShutdown: closeDb }),
  (err) => {
    logger.error('refusing to start', { err: err.message });
    process.exit(1);
  },
);
