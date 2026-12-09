'use strict';
const { QueryTypes, Op, UniqueConstraintError } = require('sequelize');
const state = require('./state');
const { createSequelize } = require('./sequelize');
const { defineModels } = require('./models');
const {
  withTransaction,
  withSystemContext,
  currentTransaction,
  activeScope,
  afterCommit,
} = require('./context');
const { withTenant, cinemaScope, inCinemaScope, TenantGuardError } = require('./tenantGuard');
const { LOCK } = require('./locks');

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
  state.set(sequelize, opts.logger);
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
  if (state.isInitialised()) await state.sequelize().close();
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
  withTenant,
  cinemaScope,
  inCinemaScope,
  currentTransaction,
  activeScope,
  afterCommit,
  TenantGuardError,
  LOCK,
  QueryTypes,
  Op,
  UniqueConstraintError,
  _setForTests,
};
