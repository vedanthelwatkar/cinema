'use strict';
// `npm run test:integration`: real SQL Server, run serially. scripts/require-db-env.js has
// already failed the run if the DB variables are missing.
module.exports = {
  testEnvironment: 'node',
  rootDir: __dirname,
  // Not <rootDir>/{...}: on Windows that gives "\{", an escaped brace, and no test is found.
  testMatch: ['**/{packages,services}/*/tests/**/*.int.test.js'],
  globalSetup: '<rootDir>/scripts/integration/globalSetup.js',
  setupFiles: ['<rootDir>/scripts/integration/setupEnv.js'],
  setupFilesAfterEnv: ['<rootDir>/scripts/jest/closeHashPool.js'],
  testTimeout: 60000,
  maxWorkers: 1, // serial from the config itself, not only via --runInBand (shared database)
};
