'use strict';
// Guard for `npm run test:integration`: fail loudly (never pass silently) when the
// SQL Server connection isn't configured.
const fs = require('node:fs');
const path = require('node:path');

const envFile = path.resolve(__dirname, '..', '.env.integration');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const required = [
  'DB_HOST',
  'DB_NAME',
  'DB_USER',
  'DB_PASSWORD',
  'DB_MIGRATION_USER',
  'DB_MIGRATION_PASSWORD',
];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(
    `\nIntegration tests NOT run: missing ${missing.join(', ')}.\n` +
      'They need a real SQL Server 2019+ database. Set the variables in the environment or in\n' +
      '.env.integration (see .env.integration.example): DB_USER/DB_PASSWORD = the cbp_app login,\n' +
      'DB_MIGRATION_USER/DB_MIGRATION_PASSWORD = the cbp_migrator login\n' +
      '(packages/db/scripts/create-logins.sql).\n',
  );
  process.exit(1);
}
const problem = require('./db/guards').integrationDbProblem(process.env);
if (problem) {
  console.error(`\nIntegration tests NOT run: ${problem}\n`);
  process.exit(1);
}
