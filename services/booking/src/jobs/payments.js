'use strict';
// Payments nobody finished, and refunds (docs/payments.md → Reconciliation job, Refunds).
const { paymentJobs } = require('@cbp/booking-core');

/** @param {object} env validated config @param {ReturnType<typeof paymentJobs>} [jobs] only tests give their own */
const moneyJobs = (env, jobs = paymentJobs(env)) => [
  { name: 'reconcilePayments', intervalMs: 30 * 1000, run: () => jobs.reconcilePayments() },
  { name: 'sendRefunds', intervalMs: 60 * 1000, run: () => jobs.sendRefunds() },
];

module.exports = { moneyJobs };
