'use strict';
// Every booking background job (docs/architecture.md → Background jobs).
const { holdJobs } = require('./holds');
const { moneyJobs } = require('./payments');
const { purgeJobs } = require('./purge');

const bookingJobs = (env) => [...holdJobs(), ...moneyJobs(env), ...purgeJobs()];

module.exports = { bookingJobs };
