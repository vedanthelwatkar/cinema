'use strict';
// npm run dev:company
// Development only: creates two sign-ins with one password you type, so a fresh database can be used at once.
//   platform@example.com   platform admin (shared lists)
//   admin@example.com      admin of a new company, "Demo Cinemas"
// The admin app has no screen for companies yet; this calls the same service as POST /platform/tenants.
// Password: DEV_COMPANY_PASSWORD or the prompt, never an argument (create-platform-admin.js says why).
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadEnv, loadDotEnv, parts } = require('@cbp/common/env');
const { configureLogger } = require('@cbp/common/logger');
const { initDb, closeDb } = require('@cbp/db');
const { findStaffForLogin } = require('@cbp/db/system');
const { createTenant } = require('../src/services/platform.service');
const { testTaxRatesProblems: devOnlyProblems } = require('../../../scripts/db/guards');
const { ask } = require('./ask');

const PLATFORM = 'platform@example.com';
const ADMIN = 'admin@example.com';

async function main() {
  loadDotEnv(path.resolve(__dirname, '..', '.env'));
  const problems = devOnlyProblems(process.env);
  if (problems.length) throw new Error(problems.join('\n'));
  const env = loadEnv([
    { NODE_ENV: parts.base.NODE_ENV, LOG_LEVEL: parts.base.LOG_LEVEL },
    parts.db,
    { BCRYPT_COST: parts.sessions.BCRYPT_COST },
  ]);
  initDb(env, { logger: configureLogger({ ...env, LOG_LEVEL: 'warn' }, 'create-dev-company') });
  try {
    if (await findStaffForLogin(ADMIN)) throw new Error(`${ADMIN} exists already: nothing to do.`);
    const password =
      process.env.DEV_COMPANY_PASSWORD || (await ask('Password for both (not shown): ', { hidden: true }));
    let platform = await findStaffForLogin(PLATFORM);
    if (!platform) {
      const made = spawnSync(process.execPath, [path.join(__dirname, 'create-platform-admin.js')], {
        env: {
          ...process.env,
          PLATFORM_ADMIN_EMAIL: PLATFORM,
          PLATFORM_ADMIN_NAME: 'Platform Admin',
          PLATFORM_ADMIN_PASSWORD: password,
        },
        stdio: 'inherit',
      });
      if (made.status !== 0) throw new Error('The platform admin was not created.');
      platform = await findStaffForLogin(PLATFORM);
    }
    await createTenant(
      { isPlatformAdmin: true, userId: platform.Id, tenantId: null, requestId: 'cli' },
      {
        code: 'demo',
        name: 'Demo Cinemas',
        defaultTimeZone: 'Asia/Kolkata',
        // The booking service finds the company by the web address of the request (apps/web on localhost).
        domains: ['localhost'],
        admin: { email: ADMIN, name: 'Demo Admin', password },
      },
      { env },
    );
    console.log(`Created. Sign in as ${ADMIN} (the company) or ${PLATFORM} (shared lists).`);
  } finally {
    await closeDb();
  }
}

main().catch((err) => {
  console.error([err.message, ...(err.details || []).map((d) => d.message)].join('\n'));
  process.exit(1);
});
