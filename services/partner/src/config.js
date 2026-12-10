'use strict';
// Validated configuration for the partner service. Read config only through this module.
const path = require('node:path');
const { loadEnv, loadDotEnv, parts } = require('@cbp/common/env');

function loadConfig(source) {
  if (!source) {
    loadDotEnv(path.resolve(__dirname, '..', '.env'));
  }
  return loadEnv(
    [parts.base, parts.db, parts.jwtVerify, parts.credentials, parts.booking],
    source || process.env,
    // A48: the customer and channel hot paths get a larger, warmer pool and more requests in
    // flight than the admin services (sizing: docs/architecture.md → Capacity).
    {
      defaults: {
        DB_POOL_MAX: 40,
        DB_POOL_MIN: 5,
        MAX_IN_FLIGHT_REQUESTS: 400,
        RATE_LIMIT_PER_IP_PER_MIN: 6000,
      },
    },
  );
}

module.exports = { loadConfig };
