'use strict';
// Ends the holds that ran out, every 30 s (docs/booking-engine.md → Expiry sweeper).
const { runBatches } = require('@cbp/common/jobs');
const { RELEASE_EXPIRED_HOLDS } = require('@cbp/booking-core');

const holdJobs = () => [
  {
    name: RELEASE_EXPIRED_HOLDS.name,
    intervalMs: 30 * 1000,
    run: () =>
      runBatches(RELEASE_EXPIRED_HOLDS, { batchSize: RELEASE_EXPIRED_HOLDS.batchSize, maxBatches: 20 }),
  },
];

module.exports = { holdJobs };
