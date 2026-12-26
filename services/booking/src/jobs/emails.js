'use strict';
// Booking emails (docs/backoffice.md → Booking emails, D143). Queued with or without a mail server, sent only with one.
const { createEmailJobs } = require('@cbp/booking-core');

const EVERY_MS = 15 * 1000;

function emailJobs(env) {
  const jobs = createEmailJobs({ env });
  return [
    { name: 'queueEmails', intervalMs: EVERY_MS, run: () => jobs.queueEmails() },
    { name: 'sendEmails', intervalMs: EVERY_MS, run: () => jobs.sendEmails() },
  ];
}

module.exports = { emailJobs };
