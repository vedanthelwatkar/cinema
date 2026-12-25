'use strict';
// npm run platform:manage-admin
// For whoever runs the server, when a platform admin forgot the password or has left (D128): nobody else can
// change such an account. Sets a new password, or deactivates the account; both end every session it had.
// Answers come from PLATFORM_ADMIN_EMAIL / PLATFORM_ADMIN_ACTION / PLATFORM_ADMIN_PASSWORD or the prompt, never
// from command-line arguments, which leak into shell history and process listings.
const path = require('node:path');
const { loadEnv, loadDotEnv, parts } = require('@cbp/common/env');
const { configureLogger } = require('@cbp/common/logger');
const { passwordProblems, hashPassword } = require('@cbp/common/auth/passwords');
const { initDb, closeDb } = require('@cbp/db');
const { ACTIONS, managePlatformAdmin } = require('../src/services/platformAdminAccess');
const { ask } = require('./ask');

if (process.argv.length > 2) {
  console.error('This script takes no arguments. Use PLATFORM_ADMIN_* environment variables or the prompt.');
  process.exit(2);
}

async function main() {
  loadDotEnv(path.resolve(__dirname, '..', '.env'));
  const env = loadEnv([
    { NODE_ENV: parts.base.NODE_ENV, LOG_LEVEL: parts.base.LOG_LEVEL },
    parts.db,
    { BCRYPT_COST: parts.sessions.BCRYPT_COST },
  ]);
  const logger = configureLogger(env, 'manage-platform-admin');

  const email = (process.env.PLATFORM_ADMIN_EMAIL || (await ask('Email: '))).trim().toLowerCase();
  const action = (
    process.env.PLATFORM_ADMIN_ACTION || (await ask(`What to do (${Object.values(ACTIONS).join(' or ')}): `))
  )
    .trim()
    .toLowerCase();
  if (!Object.values(ACTIONS).includes(action)) throw new Error('Answer password or deactivate.');
  let hash = null;
  if (action === ACTIONS.password) {
    const password =
      process.env.PLATFORM_ADMIN_PASSWORD || (await ask('New password (not shown): ', { hidden: true }));
    const problems = passwordProblems(password, { email });
    if (problems.length) throw new Error(problems.join(' '));
    hash = await hashPassword(password, env.BCRYPT_COST);
  }

  initDb(env, { logger });
  try {
    await managePlatformAdmin({ email, action, hash });
    console.log(action === ACTIONS.password ? 'The new password is set.' : 'The account is deactivated.');
  } finally {
    await closeDb();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
