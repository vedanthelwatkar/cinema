'use strict';
// Safety rules for the scripts that touch a database with high privileges (A95, A104). Pure
// functions, tested in packages/db/tests/scriptGuards.test.js.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const SCRATCH_NAME = /^[A-Za-z][A-Za-z0-9_]{0,55}_(pipe|scratch)$/;
// A whole word at the end or start of the name (cbp_test, test_cbp, cbp_test_pipe), never inside
// another word (cbp_latest, cinema_pipeline).
const TEST_DB_NAME = /(^|_)(test|pipe|scratch)(_|$)/i;

/**
 * Problems that stop scratch-db.js. It drops databases with ROLLBACK IMMEDIATE as an admin login,
 * so it only touches databases named *_pipe or *_scratch, only on this machine unless
 * SCRATCH_DB_ALLOW_REMOTE=true, and `create` needs the app and migrator passwords for the logins.
 */
function scratchDbProblems(action, name, env) {
  const problems = [];
  if (!['create', 'drop', 'check-restore'].includes(action))
    problems.push('action must be create, drop or check-restore');
  if (!SCRATCH_NAME.test(name || ''))
    problems.push('the database name must end in _pipe or _scratch (letters, digits, _; at most 64)');
  for (const k of ['DB_HOST', 'DB_ADMIN_USER', 'DB_ADMIN_PASSWORD'])
    if (!env[k]) problems.push(`${k} is not set`);
  if (
    env.DB_HOST &&
    !LOOPBACK.has(String(env.DB_HOST).toLowerCase()) &&
    env.SCRATCH_DB_ALLOW_REMOTE !== 'true'
  )
    problems.push(
      `DB_HOST ${env.DB_HOST} is not this machine (set SCRATCH_DB_ALLOW_REMOTE=true to allow it)`,
    );
  if (action === 'create')
    for (const k of ['DB_PASSWORD', 'DB_MIGRATION_PASSWORD']) if (!env[k]) problems.push(`${k} is not set`);
  return problems;
}

/** TLS on unless DB_ENCRYPT=false, like the services' env loader (DB_ENCRYPT defaults to true). */
const encryptOption = (env) => String(env.DB_ENCRYPT).toLowerCase() !== 'false';

/**
 * The integration suite migrates, truncates and rewrites its database: it runs only on one whose
 * name says it is disposable (test, pipe or scratch), unless INTEGRATION_ALLOW_ANY_DB=true.
 */
function integrationDbProblem(env) {
  if (env.INTEGRATION_ALLOW_ANY_DB === 'true' || TEST_DB_NAME.test(env.DB_NAME || '')) return null;
  return (
    `DB_NAME "${env.DB_NAME || ''}" does not look like a test database (its name must have test, ` +
    'pipe or scratch as a _-separated part). Set INTEGRATION_ALLOW_ANY_DB=true only if you are sure.'
  );
}

/**
 * Problems that stop load-test-tax-rates.js: made-up tax rates must never reach real tickets. NODE_ENV
 * must say development or test outright (unset is refused, not assumed), and the database must be on
 * this machine.
 */
function testTaxRatesProblems(env) {
  const problems = [];
  if (!['development', 'test'].includes(env.NODE_ENV))
    problems.push(`NODE_ENV must be development or test, not "${env.NODE_ENV || ''}"`);
  if (!LOOPBACK.has(String(env.DB_HOST || '').toLowerCase()))
    problems.push(`DB_HOST "${env.DB_HOST || ''}" is not this machine`);
  return problems;
}

module.exports = { scratchDbProblems, encryptOption, integrationDbProblem, testTaxRatesProblems };
