'use strict';
const { bootService } = require('@cbp/common/http/bootService');
const { loadConfig } = require('./config');
const { createApp } = require('./app');
const { bookingJobs } = require('./jobs');

bootService({
  name: 'booking',
  loadConfig,
  createApp,
  jobs: bookingJobs,
  onShutdown: (app) => app.locals.webhooks.idle(),
});
