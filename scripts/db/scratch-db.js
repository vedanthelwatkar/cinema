'use strict';
// Creates or drops a throwaway database for `make pipe` (collation Latin1_General_100_CI_AS, the one
// we recommend: docs/database.md, A4.3), so the migration and schema-drift checks run
// on a fresh database exactly as CI does (a long-lived test database can hold leftovers).
//   node scripts/db/scratch-db.js create <name>   CREATE DATABASE + packages/db/scripts/create-logins.sql
//   node scripts/db/scratch-db.js drop <name>
// Connects as DB_ADMIN_USER / DB_ADMIN_PASSWORD (a login allowed to create databases) on DB_HOST:DB_PORT.
// Refuses names not ending in _pipe / _scratch and hosts other than this machine (scripts/db/guards.js).
// Existing logins are reused; only the database users are created in the new database.
const fs = require('node:fs');
const path = require('node:path');
const { Sequelize } = require('sequelize');

const { scratchDbProblems, encryptOption } = require('./guards');

const [action, name] = process.argv.slice(2);
const env = process.env;
const problems = scratchDbProblems(action, name, env);
if (problems.length) {
  console.error(`usage: scratch-db.js create|drop <name>_pipe|<name>_scratch\n- ${problems.join('\n- ')}`);
  process.exit(2);
}

// The name is a bound parameter quoted by SQL Server itself (QUOTENAME); no SQL is built in JS.
const CREATE_SQL = `DECLARE @n sysname = :name;
IF DB_ID(@n) IS NULL BEGIN DECLARE @s nvarchar(400) = N'CREATE DATABASE ' + QUOTENAME(@n) + N' COLLATE Latin1_General_100_CI_AS'; EXEC (@s); END`;
const DROP_SQL = `DECLARE @n sysname = :name;
IF DB_ID(@n) IS NOT NULL BEGIN
  DECLARE @s nvarchar(400) = N'ALTER DATABASE ' + QUOTENAME(@n) + N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ' + QUOTENAME(@n);
  EXEC (@s);
END`;

function connect(database) {
  return new Sequelize(database, env.DB_ADMIN_USER, env.DB_ADMIN_PASSWORD, {
    dialect: 'mssql',
    host: env.DB_HOST,
    port: Number(env.DB_PORT || 1433),
    logging: false,
    dialectOptions: {
      options: {
        encrypt: encryptOption(env),
        trustServerCertificate: env.DB_TRUST_SERVER_CERTIFICATE === 'true',
      },
    },
  });
}

// create-logins.sql is written for sqlcmd: drop the :setvar lines, substitute $(DbName) and the
// password placeholders (used only if a login doesn't exist yet), and split the batches on GO.
function loginBatches(db) {
  const file = path.join(__dirname, '..', '..', 'packages/db/scripts/create-logins.sql');
  const pw = {
    app: env.DB_PASSWORD,
    migrator: env.DB_MIGRATION_PASSWORD,
    reporting: env.DB_REPORTING_PASSWORD || env.DB_PASSWORD,
    // Never the app password: a login that can set Bypass must have its own secret. Unset,
    // the placeholder stays and create-logins.sql skips the cbp_system login.
    system: env.DB_SYSTEM_PASSWORD,
  };
  const sql = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => !l.startsWith(':setvar'))
    .join('\n')
    .replaceAll('$(DbName)', db)
    .replace(/<strong-password-(app|migrator|reporting|system)>/g, (m, k) =>
      k === 'system' && !pw[k] ? m : (pw[k] || '').replaceAll("'", "''"),
    );
  return sql
    .split(/^\s*GO\s*$/im)
    .map((b) => b.trim())
    .filter(Boolean);
}

async function main() {
  const master = connect('master');
  try {
    if (action === 'drop') {
      await master.query(DROP_SQL, { replacements: { name } });
      return;
    }
    await master.query(CREATE_SQL, { replacements: { name } });
  } finally {
    await master.close();
  }
  const db = connect(name);
  try {
    for (const batch of loginBatches(name)) await db.query(batch);
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(`scratch-db ${action} ${name}: ${err.message}`);
  process.exit(1);
});
