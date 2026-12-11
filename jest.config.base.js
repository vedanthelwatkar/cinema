'use strict';
// Unit tests: `npm test` (per workspace). Integration tests (*.int.test.js, real SQL Server)
// run only through `npm run test:integration`.
module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/**/*.test.js'],
  testPathIgnorePatterns: ['/node_modules/', '\\.int\\.test\\.js$'],
  clearMocks: true,
  setupFilesAfterEnv: [require('node:path').join(__dirname, 'scripts', 'jest', 'closeHashPool.js')],
  restoreMocks: true,
  // Coverage basis (D44): every src file counts, whether a test loads it or not, except process
  // entrypoints and boot config (they listen or read the environment at start-up) and helpers
  // only tests use. .github/scripts/coverage.js runs jest in each workspace, so CI measures
  // the same thing.
  // src/worker.js files are boot-only (A73): job logic belongs in src/jobs, which counts.
  // src/auth/hashWorker.js runs in a worker thread, which coverage can't see; hashPool tests drive it.
  collectCoverageFrom: [
    'src/**/*.js',
    '!src/server.js',
    '!src/worker.js',
    '!src/config.js',
    '!src/test/**',
    '!src/auth/hashWorker.js',
  ],
};
