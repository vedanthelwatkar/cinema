'use strict';
// Validated configuration for the backoffice service. Read config only through this module.
const path = require('node:path');
const { loadEnv, loadDotEnv, parts } = require('@cbp/common/env');

function loadConfig(source) {
  if (!source) {
    loadDotEnv(path.resolve(__dirname, '..', '.env'));
  }
  return loadEnv(
    [
      parts.base,
      parts.db,
      parts.jwtVerify,
      parts.staffSigning,
      parts.sessions,
      parts.upload,
      parts.privateUpload,
      parts.credentials,
      parts.gateway,
      parts.clientProcedures,
    ],
    source || process.env,
    // D87: a whole office shares one address, and one screen of the admin app makes ~13 requests.
    { defaults: { RATE_LIMIT_PER_IP_PER_MIN: 3000 } },
  );
}

module.exports = { loadConfig };
