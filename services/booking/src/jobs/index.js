'use strict';
// Every booking background job (docs/architecture.md → Background jobs). Week 4 adds
// releaseExpiredHolds, reconcilePayments and sendEmails here (design: docs/booking-engine.md).
const { purgeJobs } = require('./purge');

const bookingJobs = () => [...purgeJobs()];

module.exports = { bookingJobs };
