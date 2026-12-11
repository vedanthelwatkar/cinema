'use strict';
// Runs every migration's up() (and seeders) with the migration login. Used by globalSetup and
// the run-twice test. Migrations are idempotent, so no SequelizeMeta bookkeeping is needed here.
const fs = require('node:fs');
const path = require('node:path');
const { Sequelize } = require('sequelize');
const { loadEnv, parts } = require('@cbp/common/env');
const { createSequelize } = require('@cbp/db/sequelize');

const dbDir = path.resolve(__dirname, '..', '..', 'packages', 'db');

function testEnv(overrides = {}) {
  // CI creates the cbp_system login and must use it, as production does: a dropped variable would
  // otherwise move every system transaction to the migration login without a single test failing.
  if (process.env.CI === 'true' && !process.env.DB_SYSTEM_USER)
    throw new Error('DB_SYSTEM_USER is not set: CI runs system transactions as cbp_system (D51).');
  // Locally, without a cbp_system login in .env.integration, system transactions use the migration
  // login, which the RLS predicate also lets bypass (D51). Tests only.
  const system = process.env.DB_SYSTEM_USER
    ? {}
    : {
        DB_SYSTEM_USER: process.env.DB_MIGRATION_USER,
        DB_SYSTEM_PASSWORD: process.env.DB_MIGRATION_PASSWORD,
      };
  return loadEnv([parts.db], { ...process.env, ...system, ...overrides });
}

function migratorSequelize() {
  const env = testEnv();
  return createSequelize(env, {
    user: process.env.DB_MIGRATION_USER,
    password: process.env.DB_MIGRATION_PASSWORD,
  });
}

const list = (sub) =>
  fs
    .readdirSync(path.join(dbDir, sub))
    .filter((f) => f.endsWith('.js'))
    .sort()
    .map((f) => ({ name: f, mod: require(path.join(dbDir, sub, f)) }));

async function migrateAll(sequelize, { seed = true } = {}) {
  const qi = sequelize.getQueryInterface();
  for (const m of list('migrations')) await m.mod.up(qi, Sequelize);
  if (seed) for (const s of list('seeders')) await s.mod.up(qi, Sequelize);
}

module.exports = { testEnv, migratorSequelize, migrateAll, list };
