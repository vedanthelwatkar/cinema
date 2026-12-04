'use strict';
// npm run platform:create-admin
// Creates a platform admin (User with TenantId NULL, IsPlatformAdmin = 1). Email, name and
// password come from PLATFORM_ADMIN_EMAIL / PLATFORM_ADMIN_NAME / PLATFORM_ADMIN_PASSWORD or an
// interactive prompt (password not echoed) — never from command-line arguments, which leak into
// shell history and process listings.
const readline = require('node:readline');
const Joi = require('joi');
const { loadEnv, parts } = require('@cbp/common/env');
const { configureLogger } = require('@cbp/common/logger');
const { passwordProblems, hashPassword } = require('@cbp/common/auth/passwords');
const { initDb, closeDb, withSystemContext, getModels, UniqueConstraintError } = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const fs = require('node:fs');
const path = require('node:path');

if (process.argv.length > 2) {
  console.error('This script takes no arguments. Use PLATFORM_ADMIN_* environment variables or the prompt.');
  process.exit(2);
}

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => {
        if (s.includes(question)) rl.output.write(s);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function main() {
  const envFile = path.resolve(__dirname, '..', '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const env = loadEnv([
    { NODE_ENV: parts.base.NODE_ENV, LOG_LEVEL: parts.base.LOG_LEVEL },
    parts.db,
    { BCRYPT_COST: parts.jwtSign.BCRYPT_COST },
  ]);
  const logger = configureLogger(env, 'create-platform-admin');

  const email = (process.env.PLATFORM_ADMIN_EMAIL || (await ask('Email: '))).trim().toLowerCase();
  const name = (process.env.PLATFORM_ADMIN_NAME || (await ask('Name: '))).trim();
  const password =
    process.env.PLATFORM_ADMIN_PASSWORD || (await ask('Password (not shown): ', { hidden: true }));

  const { error } = Joi.object({
    email: Joi.string().email({ tlds: false }).max(254).required(),
    name: Joi.string().min(2).max(150).required(),
  }).validate({ email, name });
  if (error) throw new Error(error.message);
  const problems = passwordProblems(password, { email });
  if (problems.length) throw new Error(problems.join(' '));

  const hash = await hashPassword(password, env.BCRYPT_COST);
  initDb(env, { logger });
  try {
    const id = await withSystemContext('platform:create-admin-script', async () => {
      const { User } = getModels();
      const user = await User.create({
        TenantId: null,
        Email: email,
        PasswordHash: hash,
        Name: name,
        Status: 'ACTIVE',
        IsPlatformAdmin: true,
      });
      await audit(
        { tenantId: null, userId: null, requestId: 'cli' },
        { action: 'PLATFORM_ADMIN_CREATED', entity: 'User', entityId: user.Id, after: { email, name } },
      );
      return user.Id;
    });
    console.log(`Platform admin created (id ${id}).`);
  } catch (err) {
    if (err instanceof UniqueConstraintError)
      throw new Error('A user with this email already exists.', { cause: err });
    throw err;
  } finally {
    await closeDb();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
