'use strict';
require('./setupEnv');
const { migratorSequelize, migrateAll } = require('./migrator');

module.exports = async function globalSetup() {
  const sequelize = migratorSequelize();
  try {
    await migrateAll(sequelize);
  } finally {
    await sequelize.close();
  }
};
