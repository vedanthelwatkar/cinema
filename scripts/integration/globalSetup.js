'use strict';
require('./setupEnv');
const { migratorSequelize, migrateAll } = require('./migrator');
const { integrationDbProblem } = require('../db/guards');

module.exports = async function globalSetup() {
  // Also here, for runs that skip `npm run test:integration` (A104).
  const problem = integrationDbProblem(process.env);
  if (problem) throw new Error(problem);
  const sequelize = migratorSequelize();
  try {
    await migrateAll(sequelize);
  } finally {
    await sequelize.close();
  }
};
