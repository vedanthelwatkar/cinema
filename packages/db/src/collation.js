'use strict';
// A4.3 / R18: under a SQL_* collation (e.g. SQL_Latin1_General_CP1_CI_AS, the SQL Server setup
// default) a VARCHAR column compared with an NVARCHAR parameter can't seek its index, so string
// lookups become scans. Raw hot-path SQL casts its parameters (idempotency.js, system.js), but
// Sequelize model queries don't. The database must use a Windows collation; we recommend
// Latin1_General_100_CI_AS (docs/database.md, Q22).
const { QueryTypes } = require('sequelize');
const state = require('./state');
const { isDbUnavailable, isLoginRefused, isPoolTimeout } = require('./unavailable');

/** @returns {string|null} why the collation is unsuitable, or null when it is fine */
function collationProblem(collation) {
  if (typeof collation !== 'string' || !collation) return 'unknown database collation';
  if (/^SQL_/i.test(collation))
    return `database collation ${collation} is a SQL_* collation: VARCHAR lookups with Unicode parameters become scans; use Latin1_General_100_CI_AS`;
  return null;
}

/**
 * Check the database collation at boot. A SQL_* collation stops a production boot and is
 * logged as a warning elsewhere. Outside production an unreachable database skips the check
 * (logged); in production the error goes to assertDatabase, which waits for the database.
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
    if (strict) throw err;
    state.logger().warn('collation check skipped: database not reachable', { err: err.message });
    return;
  }
  const problem = collationProblem(collation);
  if (!problem) return;
  if (strict) throw new Error(problem);
  state.logger().warn(problem);
}

// A4.1 (D51): the app login must not be able to honour Bypass, and withSystemContext must run
// as cbp_system. A wrong DB_USER / DB_SYSTEM_USER pairing would otherwise go unnoticed until a
// cross-tenant read succeeded.
// w: whether the login may write the tax rates, which shows that limit-logins.sql hasn't run (D128).
const IDENTITY_SQL = `SELECT USER_NAME() AS u, CAST(ISNULL(IS_ROLEMEMBER('db_owner'), 0) AS INT) AS o,
  ISNULL(HAS_PERMS_BY_NAME(N'dbo.State_Tax_Master', N'OBJECT', N'UPDATE'), 0) AS w`;
const BYPASS_USERS = new Set(['cbp_system', 'cbp_migrator', 'dbo']);

/**
 * @param {{u: string, o: number, w: number}} app identity of the app pool
 * @param {{u: string, o: number, w: number}|null} system identity of the system pool (null: not configured)
 * @returns {string[]} problems, empty when fine
 */
function identityProblems(app, system) {
  const out = [];
  if (app && (BYPASS_USERS.has(String(app.u).toLowerCase()) || Number(app.o) === 1))
    out.push(
      `the app pool runs as ${app.u}, which can honour the RLS Bypass flag: DB_USER must be the cbp_app login`,
    );
  if (system && String(system.u).toLowerCase() !== 'cbp_system')
    out.push(`the system pool runs as ${system.u}: DB_SYSTEM_USER must be the cbp_system login (D51)`);
  if ([app, system].some((login) => Number(login?.w) === 1))
    out.push(
      'the service logins can write the shared lists: run packages/db/scripts/limit-logins.sql (D128)',
    );
  return out;
}

// D87: Row-Level Security reads SESSION_CONTEXT, which Microsoft documents as able to return wrong
// results (or fail the query) inside a parallel plan on several SQL Server versions. Trace flag 11042
// keeps such queries serial. withTenant() still filters every query, so this only warns.
const TRACE_SQL = 'DBCC TRACESTATUS(11042, -1) WITH NO_INFOMSGS';
async function warnParallelSessionContext() {
  try {
    const [row] = await state.sequelize().query(TRACE_SQL, { type: QueryTypes.SELECT });
    if (row && Number(row.Global) === 1) return;
    state
      .logger()
      .warn('SQL Server trace flag 11042 is off: set -T11042 as a startup parameter (docs/database.md)');
  } catch (err) {
    state.logger().warn('trace flag 11042 could not be checked', { err: err.message });
  }
}

const RETRY_MS = 5000;
// SQL Server also refuses a correct login while the database is still recovering after a restart, so a
// refusal is tried a few times, far apart: enough for that, too few to lock the login out.
const LOGIN_RETRY_MS = 20000;
const LOGIN_TRIES = 4;
// After about a minute the wait is logged as an error: it may be a wrong DB_HOST or certificate setting.
const QUIET_TRIES = 12;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Boot checks: database collation, then the identity of each pool. In production any problem
 * stops the boot, and an unreachable database is waited for (D105): the service doesn't listen until
 * the checks have passed, so it never looks healthy with a wrong password. Elsewhere problems are
 * logged and an unreachable database skips the checks.
 * @param {{ strict: boolean, wait?: (ms: number) => Promise<void> }} opts strict = production; wait: tests only
 */
async function assertDatabase({ strict, wait = sleep }) {
  if (!strict) return runChecks({ strict });
  let refused = 0;
  for (let tries = 1; ; tries += 1) {
    try {
      return await runChecks({ strict });
    } catch (err) {
      // At boot nothing else uses the pool, so no connection in time means the database is slow or silent.
      if (!isDbUnavailable(err) && !isPoolTimeout(err)) throw err;
      const login = isLoginRefused(err);
      if (login && ++refused >= LOGIN_TRIES)
        throw new Error('the database refused the login: check DB_USER, DB_SYSTEM_USER and their passwords', {
          cause: err,
        });
      const log = state.logger();
      const say = tries > QUIET_TRIES ? log.error : log.warn;
      say.call(log, login ? 'database login refused, trying again' : 'waiting for the database', {
        err: err.message,
      });
      await wait(login ? LOGIN_RETRY_MS : RETRY_MS);
    }
  }
}

async function runChecks({ strict }) {
  await assertCollation({ strict });
  let app;
  let system = null;
  try {
    const db = state.sequelize();
    [app] = await db.query(IDENTITY_SQL, { type: QueryTypes.SELECT });
    const sys = state.systemSequelize();
    if (sys !== db) [system] = await sys.query(IDENTITY_SQL, { type: QueryTypes.SELECT });
  } catch (err) {
    if (strict) throw err;
    state.logger().warn('login check skipped: database not reachable', { err: err.message });
    return;
  }
  await warnParallelSessionContext();
  const problems = identityProblems(app, system);
  if (!problems.length) return;
  if (strict) throw new Error(problems.join('; '));
  for (const p of problems) state.logger().warn(p);
}

module.exports = { collationProblem, assertCollation, identityProblems, assertDatabase };
