'use strict';
// A4.3 / R18: under a SQL_* collation (e.g. SQL_Latin1_General_CP1_CI_AS, the SQL Server setup
// default) a VARCHAR column compared with an NVARCHAR parameter can't seek its index, so string
// lookups become scans. Raw hot-path SQL casts its parameters (idempotency.js, system.js), but
// Sequelize model queries don't. The database must use a Windows collation; we recommend
// Latin1_General_100_CI_AS (docs/database.md, Q22).
const { QueryTypes } = require('sequelize');
const state = require('./state');

/** @returns {string|null} why the collation is unsuitable, or null when it is fine */
function collationProblem(collation) {
  if (typeof collation !== 'string' || !collation) return 'unknown database collation';
  if (/^SQL_/i.test(collation))
    return `database collation ${collation} is a SQL_* collation: VARCHAR lookups with Unicode parameters become scans; use Latin1_General_100_CI_AS`;
  return null;
}

/**
 * Check the database collation at boot. A SQL_* collation stops a production boot and is
 * logged as a warning elsewhere. If the database can't be reached the check is skipped
 * (logged), so service start order never matters.
 * @param {{ strict: boolean }} opts strict = production
 */
async function assertCollation({ strict }) {
  let collation;
  try {
    const [row] = await state
      .sequelize()
      .query("SELECT CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS NVARCHAR(128)) AS c", {
        type: QueryTypes.SELECT,
      });
    collation = row && row.c;
  } catch (err) {
    state.logger().warn('collation check skipped: database not reachable', { err: err.message });
    return;
  }
  const problem = collationProblem(collation);
  if (!problem) return;
  if (strict) throw new Error(problem);
  state.logger().warn(problem);
}

module.exports = { collationProblem, assertCollation };
