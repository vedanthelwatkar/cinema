'use strict';
const { loadConfig } = require('./config');
const { configureLogger } = require('@cbp/common/logger');
const { initDb } = require('@cbp/db');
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
const server = app.listen(env.PORT, () => logger.info('listening', { port: env.PORT }));
server.requestTimeout = env.HTTP_REQUEST_TIMEOUT_MS;
