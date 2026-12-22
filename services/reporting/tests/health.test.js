'use strict';
const { appShellSuite } = require('../../../scripts/jest/appShellSuite');
const { createApp } = require('../src/app');

appShellSuite('reporting', createApp, { base: '/api/reports' });
