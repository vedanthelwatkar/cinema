'use strict';
// Validated configuration for the backoffice service. Read config only through this module.
const fs = require('node:fs');
const path = require('node:path');
const { loadEnv, parts } = require('@cbp/common/env');

function loadConfig(source) {
  if (!source) {
    const envFile = path.resolve(__dirname, '..', '.env');
    if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  }
  return loadEnv(
    [parts.base, parts.db, parts.jwtVerify, parts.jwtSign, parts.upload, parts.credentials, parts.smtp],
    source || process.env,
  );
}

module.exports = { loadConfig };
