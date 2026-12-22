'use strict';
const { bootService } = require('@cbp/common/http/bootService');
const { configureHashPool, closeHashPool } = require('@cbp/common/auth/hashPool');
const { dummyHash } = require('@cbp/common/auth/passwords');
const { loadConfig } = require('./config');
const { createApp } = require('./app');

bootService({
  name: 'backoffice',
  loadConfig,
  createApp,
  beforeApp: (env, logger) => {
    // bcrypt off the event loop (A42); the unknown-account stand-in hash is made now, not on the
    // first failed login.
    configureHashPool({ threads: env.BCRYPT_THREADS, maxQueue: env.BCRYPT_MAX_QUEUE });
    dummyHash(env.BCRYPT_COST).catch((err) => logger.warn('dummy hash warm-up failed', { err }));
  },
  onShutdown: async (app) => {
    await app.locals.drain(); // queued forgot-password work (A55)
    await closeHashPool();
  },
});
