'use strict';
const { appShellSuite } = require('../../../scripts/jest/appShellSuite');
const { createApp } = require('../src/app');

appShellSuite('booking', createApp);
