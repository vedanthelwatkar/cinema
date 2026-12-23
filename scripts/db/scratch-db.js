'use strict';
// Creates or drops a throwaway database for `npm run pipe` (collation Latin1_General_100_CI_AS, the one
// we recommend: docs/database.md, A4.3), so the migration and schema-drift checks run
// on a fresh database exactly as CI does (a long-lived test database can hold leftovers).
//   node scripts/db/scratch-db.js create <name>   CREATE DATABASE + packages/db/scripts/create-logins.sql
//   node scripts/db/scratch-db.js drop <name>
//   node scripts/db/scratch-db.js check-restore <name>   create it, restore db/backup/schema.sql into it
//       (any error stops), compare its objects with the file, drop it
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
  console.error(
    `usage: scratch-db.js create|drop|check-restore <name>_pipe|<name>_scratch\n- ${problems.join('\n- ')}`,
  );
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
    pool: { max: 1 }, // SET options and ALTER DATABASE need one session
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
  return batches(sql);
}

const batches = (sql) =>
  sql
    .split(/^\s*GO\s*$/im)
    .map((b) => b.trim())
    .filter(Boolean);

const COUNT_SQL = `SELECT (SELECT COUNT(*) FROM sys.tables WHERE is_ms_shipped = 0) AS tables,
  (SELECT COUNT(*) FROM sys.triggers WHERE is_ms_shipped = 0 AND parent_class = 1) AS triggers,
  (SELECT COUNT(*) FROM sys.foreign_keys) AS foreignKeys,
  (SELECT COUNT(*) FROM sys.security_predicates) AS predicates`;

/** The backup must rebuild everything it lists: a batch that fails stops, then the counts are compared. */
async function checkRestore() {
  const file = fs.readFileSync(path.join(__dirname, '..', '..', 'db/backup/schema.sql'), 'utf8');
  const count = (re) => (file.match(re) || []).length;
  const want = {
    tables: count(/^CREATE TABLE /gm),
    triggers: count(/^CREATE\s+(OR ALTER\s+)?TRIGGER /gm),
    foreignKeys: count(/ FOREIGN KEY \(/g),
    predicates: count(/^\s+ADD (FILTER|BLOCK) PREDICATE /gm),
  };
  const db = connect(name);
  try {
    for (const batch of batches(file)) await db.query(batch);
    const [[got]] = await db.query(COUNT_SQL);
    for (const k of Object.keys(want))
      if (Number(got[k]) !== want[k]) throw new Error(`restored ${got[k]} ${k}, the file has ${want[k]}`);
    console.log(`schema.sql restores: ${JSON.stringify(want)}`);
  } finally {
    await db.close();
  }
}

const dropDatabase = async () => {
  const master = connect('master');
  try {
    await master.query(DROP_SQL, { replacements: { name } });
  } finally {
    await master.close();
  }
};

async function main() {
  if (action === 'drop') return dropDatabase();
  if (action === 'check-restore') await dropDatabase();
  const master = connect('master');
  try {
    await master.query(CREATE_SQL, { replacements: { name } });
  } finally {
    await master.close();
  }
  if (action === 'check-restore') {
    try {
      return await checkRestore();
    } finally {
      await dropDatabase();
    }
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
