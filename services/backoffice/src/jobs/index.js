'use strict';
// Every back-office background job (docs/architecture.md → Background jobs).
const { runBatches } = require('@cbp/common/jobs');
const { CLOSE_SHOWS, PURGE_SHOW_SEATS } = require('./shows');
const { releaseHouseSeats } = require('./houseSeats');

const MINUTE_MS = 60 * 1000;

const backofficeJobs = () => [
  {
    name: CLOSE_SHOWS.name,
    intervalMs: 5 * MINUTE_MS,
    run: () => runBatches(CLOSE_SHOWS, { batchSize: 500, maxBatches: 20 }),
  },
  { name: 'releaseHouseSeats', intervalMs: MINUTE_MS, run: () => releaseHouseSeats() },
  {
    // Hourly: over a million seats a day at 300 cinemas, and one run deletes at most 800,000.
    name: PURGE_SHOW_SEATS.name,
    intervalMs: 60 * MINUTE_MS,
    run: () => runBatches(PURGE_SHOW_SEATS, { batchSize: 4000, maxBatches: 200 }),
  },
];

module.exports = { backofficeJobs };
