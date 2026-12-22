'use strict';
const { appShellSuite } = require('../../../scripts/jest/appShellSuite');
const { createApp } = require('../src/app');

appShellSuite('partner', createApp, { base: '/api/partner' });
