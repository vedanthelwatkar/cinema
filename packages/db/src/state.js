'use strict';
// Holds the initialised Sequelize instance and logger (set by initDb()).
let _sequelize = null;
let _logger = null;

module.exports = {
  set(sequelize, logger) {
    _sequelize = sequelize;
    _logger = logger;
  },
  sequelize() {
    if (!_sequelize) throw new Error('@cbp/db is not initialised: call initDb(config) at boot');
    return _sequelize;
  },
  logger() {
    return _logger || require('@cbp/common/logger').logger;
  },
  isInitialised() {
    return Boolean(_sequelize);
  },
};
