'use strict';
// Unit tests: `npm test` (per workspace). Integration tests (*.int.test.js, real SQL Server)
// run only through `npm run test:integration`.
module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/**/*.test.js'],
  testPathIgnorePatterns: ['/node_modules/', '\\.int\\.test\\.js$'],
  clearMocks: true,
  restoreMocks: true,
};
