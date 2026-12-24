'use strict';
// `npm run test:integration:tz` (F1): the time-sensitive integration tests again with the process
// in Asia/Kolkata (+05:30), the zone the client's servers run in. CI runners default to UTC, where
// a Date written with the local offset looks right; here it would be stored 5h30 late. A small
// targeted second run, not the whole suite twice.
const base = require('./jest.integration.config');

// Here, in the main process: test files get a copy of process.env, where a change does nothing.
// Node applies a change to TZ at once, on every platform (no shell `TZ=` needed); the tests run
// in this process (--runInBand, maxWorkers 1).
process.env.TZ = 'Asia/Kolkata';

module.exports = {
  ...base,
  testMatch: [
    '<rootDir>/services/backoffice/tests/screens.int.test.js',
    '<rootDir>/services/backoffice/tests/cinemaSeatRules.int.test.js',
    '<rootDir>/services/backoffice/tests/copyShows.int.test.js',
    '<rootDir>/services/backoffice/tests/jobs.int.test.js',
    '<rootDir>/services/backoffice/tests/clientProcedures.int.test.js',
    '<rootDir>/services/booking/tests/purge.int.test.js',
    '<rootDir>/packages/db/tests/models.int.test.js',
  ],
  setupFiles: [...base.setupFiles, '<rootDir>/scripts/integration/setupTimeZone.js'],
};
