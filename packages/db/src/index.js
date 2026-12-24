'use strict';
const { QueryTypes, Op, UniqueConstraintError, literal } = require('sequelize');
const state = require('./state');
const { createSequelize } = require('./sequelize');
const { defineModels } = require('./models');
const {
  withTransaction,
  withSystemContext,
  withDetachedTransaction,
  currentTransaction,
  activeScope,
  afterCommit,
} = require('./context');
const { withTenant, cinemaScope, inCinemaScope, TenantGuardError } = require('./tenantGuard');
const { LOCK } = require('./locks');
const { createClientProcedures } = require('./clientProcedures');
const { withDeadlockRetry, isDeadlock } = require('./retry');
const { isDbUnavailable } = require('./unavailable');
const { assertCollation, assertDatabase, collationProblem } = require('./collation');
const { withRequestSignal, checkRequestSignal, withoutRequestSignal } = require('./requestSignal');

let models = null;

/**
 * Initialise the shared Sequelize instance and models. Call once per process at boot.
 * @param {object} cfg validated env with DB_* keys
 * @param {{ logger?: object, override?: { user?: string, password?: string } }} [opts]
 */
function initDb(cfg, opts = {}) {
  if (state.isInitialised()) return { sequelize: state.sequelize(), models };
  const sequelize = createSequelize(cfg, opts.override);
  models = defineModels(sequelize);
  // D51: RLS Bypass counts only for the system login, so system transactions get their own pool.
  // Models stay on the app instance; a query inside a system transaction runs on that
  // transaction's connection (Sequelize uses options.transaction.connection, set from CLS).
  const system =
    cfg.DB_SYSTEM_USER && !opts.override
      ? createSequelize(cfg, { user: cfg.DB_SYSTEM_USER, password: cfg.DB_SYSTEM_PASSWORD })
      : null;
  state.set(sequelize, opts.logger, system);
  return { sequelize, models };
}

/** For tests: wire a pre-built instance (e.g. with stubbed models). */
function _setForTests(sequelize, m, logger) {
  state.set(sequelize, logger);
  models = m;
}

function getModels() {
  if (!models) throw new Error('@cbp/db is not initialised: call initDb(config) at boot');
  return models;
}

async function closeDb() {
  if (state.isInitialised()) {
    const system = state.systemSequelize();
    await state.sequelize().close();
    if (system !== state.sequelize()) await system.close();
  }
  state.set(null, null);
  models = null;
}

module.exports = {
  initDb,
  closeDb,
  getModels,
  getSequelize: () => state.sequelize(),
  withTransaction,
  withSystemContext,
  withDetachedTransaction,
  withTenant,
  cinemaScope,
  inCinemaScope,
  currentTransaction,
  activeScope,
  afterCommit,
  withRequestSignal,
  checkRequestSignal,
  withoutRequestSignal,
  TenantGuardError,
  LOCK,
  withDeadlockRetry,
  createClientProcedures,
  isDeadlock,
  isDbUnavailable,
  assertCollation,
  assertDatabase,
  collationProblem,
  QueryTypes,
  Op,
  literal,
  UniqueConstraintError,
  _setForTests,
};
