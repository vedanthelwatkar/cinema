'use strict';
// Every booking background job (docs/architecture.md → Background jobs). Week 6 adds reconcilePayments.
const { holdJobs } = require('./holds');
const { purgeJobs } = require('./purge');

const bookingJobs = () => [...holdJobs(), ...purgeJobs()];

module.exports = { bookingJobs };
