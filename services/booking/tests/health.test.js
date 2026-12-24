'use strict';
const { appShellSuite } = require('../../../scripts/jest/appShellSuite');
const { createApp } = require('../src/app');

// The shell needs neither keys nor a database.
appShellSuite('booking', (env) => createApp(env, { tokens: {}, booking: {} }), { base: '/api/booking' });
