'use strict';
const { loadConfig } = require('./config');
const { configureLogger } = require('@cbp/common/logger');
const { initDb, closeDb } = require('@cbp/db');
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
startServer({ app, env, logger, onShutdown: closeDb });
