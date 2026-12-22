'use strict';
// jest.integration.tz.config.js set TZ for the process: fail loudly if it did not reach the tests.
if (new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset() !== -330)
  throw new Error('Expected TZ=Asia/Kolkata (+05:30)');
