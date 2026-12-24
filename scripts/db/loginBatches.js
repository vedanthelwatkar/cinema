'use strict';
// packages/db/scripts/create-logins.sql is written for sqlcmd. scratch-db.js sends it through the
// driver instead, so this turns it into plain T-SQL batches: the sqlcmd lines (:setvar, :on error)
// go, $(DbName) and the password placeholders are filled in, and GO splits the batches.
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', '..', 'packages/db/scripts/create-logins.sql');

const batches = (sql) =>
  sql
    .split(/^\s*GO\s*$/im)
    .map((b) => b.trim())
    .filter(Boolean);

/** Passwords count only for logins that don't exist yet; the script stops if one of those has none. */
function loginBatches(db, env) {
  const pw = {
    app: env.DB_PASSWORD,
    migrator: env.DB_MIGRATION_PASSWORD,
    reporting: env.DB_REPORTING_PASSWORD || env.DB_PASSWORD,
    // Never the app password: a login that can set Bypass must have its own secret.
    system: env.DB_SYSTEM_PASSWORD,
  };
  const sql = fs
    .readFileSync(FILE, 'utf8')
    .split('\n')
    .filter((l) => !l.startsWith(':'))
    .join('\n')
    .replaceAll('$(DbName)', db)
    .replace(/<strong-password-(app|migrator|reporting|system)>/g, (m, k) =>
      pw[k] ? pw[k].replaceAll("'", "''") : m,
    );
  return batches(sql);
}

module.exports = { batches, loginBatches };
