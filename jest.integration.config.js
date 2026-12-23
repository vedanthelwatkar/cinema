'use strict';
// `npm run test:integration`: real SQL Server, run serially. scripts/require-db-env.js has
// already failed the run if the DB variables are missing.
module.exports = {
  testEnvironment: 'node',
  rootDir: __dirname,
  // Not <rootDir>/{...}: on Windows that gives "\{", an escaped brace, and no test is found.
  testMatch: ['**/{packages,services}/*/tests/**/*.int.test.js'],
  // Plain CommonJS and no jest.mock here, so there is nothing to transform. Transforming would write
  // every file to a cache in the temp folder, and on Windows one such write can block the process
  // for 30 s or more: long enough for the first database connection to time out.
  transform: {},
  globalSetup: '<rootDir>/scripts/integration/globalSetup.js',
  setupFiles: ['<rootDir>/scripts/integration/setupEnv.js'],
  setupFilesAfterEnv: ['<rootDir>/scripts/jest/closeHashPool.js'],
  testTimeout: 60000,
  maxWorkers: 1, // serial from the config itself, not only via --runInBand (shared database)
};
