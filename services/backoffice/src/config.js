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
      parts.credentials,
      parts.smtp,
      parts.clientProcedures,
    ],
    source || process.env,
  );
}

module.exports = { loadConfig };
