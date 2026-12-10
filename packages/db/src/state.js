'use strict';
// Holds the initialised Sequelize instance and logger (set by initDb()).
let _sequelize = null;
let _system = null;
let _logger = null;

module.exports = {
  /** @param {object} [system] the system-login instance (D51); defaults to the app instance */
  set(sequelize, logger, system = null) {
    _sequelize = sequelize;
    _system = system;
    _logger = logger;
  },
  sequelize() {
    if (!_sequelize) throw new Error('@cbp/db is not initialised: call initDb(config) at boot');
    return _sequelize;
  },
  /** Connections for withSystemContext: the cbp_system login when configured. */
  systemSequelize() {
    return _system || module.exports.sequelize();
  },
  logger() {
    return _logger || require('@cbp/common/logger').logger;
  },
  isInitialised() {
    return Boolean(_sequelize);
  },
};
