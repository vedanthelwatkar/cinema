'use strict';
// The ONLY place that sets SQL Server SESSION_CONTEXT (D16; a unit test enforces this).
//
// withTransaction(ctx, fn)     → one transaction whose first statement sets TenantId = ctx.tenantId
//                                and Bypass = 0. RLS filters/blocks on it.
// withSystemContext(reason, fn) → one transaction with TenantId = NULL and Bypass = 1; the reason
//                                is logged. Only for pre-tenant lookups (D13), platform routes, jobs.
//
// Both clear the keys before the connection goes back to the pool. If clearing fails the
// connection is closed so the pool discards it instead of reusing a connection with a context.
const { QueryTypes } = require('sequelize');
const { namespace, als } = require('./cls');
const state = require('./state');
const { checkRequestSignal, withoutRequestSignal } = require('./requestSignal');

const SET_SQL =
  "EXEC sp_set_session_context @key = N'TenantId', @value = :tenantId; " +
  "EXEC sp_set_session_context @key = N'Bypass', @value = :bypass;";

async function setContext(transaction, tenantId, bypass) {
  // Runs on transaction.connection, whichever pool the transaction came from.
  await state.sequelize().query(SET_SQL, {
    transaction,
    replacements: { tenantId, bypass },
    type: QueryTypes.RAW,
  });
}

async function clearContext(transaction) {
  try {
    await setContext(transaction, null, null);
  } catch (err) {
    state.logger().error('failed to clear session context; closing connection', { err });
    try {
      transaction.connection.close();
    } catch {
      // already gone
    }
    // Rethrow: the transaction then rolls back on a dead connection and Sequelize destroys it
    // (forceCleanup) instead of returning a connection that may still carry a context.
    throw err;
  }
}

function activeScope() {
  return namespace.get('dbScope');
}

function currentTransaction() {
  const scope = activeScope();
  const t = namespace.get('transaction');
  // After commit Sequelize clears CLS 'transaction'; the scope must not outlive it.
  return scope && t && t === scope.transaction && !t.finished ? t : undefined;
}

async function run(scope, fn) {
  const existing = activeScope();
  if (existing) {
    const same =
      existing.system === scope.system &&
      existing.tenantId === scope.tenantId &&
      currentTransaction() === existing.transaction;
    if (!same) throw new Error('Nested transaction with a different tenant/system scope is not allowed');
    return fn(currentTransaction());
  }
  // A5.2: no new transaction for a request past its deadline or whose client has gone.
  checkRequestSignal();
  const hooks = [];
  // D51: system scopes run on the system login's pool (the only service login whose Bypass counts).
  const db = scope.system ? state.systemSequelize() : state.sequelize();
  const result = await db.transaction(async (t) => {
    // eslint-disable-next-line no-restricted-syntax -- the scope's after-commit callback list, not Sequelize's hooks option
    namespace.set('dbScope', Object.freeze({ ...scope, transaction: t, hooks }));
    let result;
    try {
      // Inside the try: if the batch fails half-way (e.g. timeout after TenantId was set),
      // the catch still clears both keys.
      await setContext(t, scope.tenantId, scope.system ? 1 : 0);
      result = await fn(t);
    } catch (err) {
      // fn's error wins (a deadlock 1205 must reach the caller's retry). clearContext has
      // already logged and closed the connection if clearing failed; the rollback then runs on
      // a dead connection and Sequelize discards it.
      await clearContext(t).catch(() => {});
      throw err;
    }
    // fn succeeded: a clear failure must abort the commit (never commit, then pool, a
    // connection that may still carry a context).
    await clearContext(t);
    return result;
  });
  // Committed (a throw above skips this: rolled back, nothing runs).
  for (const hook of hooks) await runHook(hook);
  return result;
}

/** Run a hook outside any transaction context; a failure only logs (e.g. a file delete). */
async function runHook(fn) {
  try {
    // Outside the transaction's CLS AND the request signal: the hook's own transaction (e.g. a
    // file cleanup) must run even if the client left or the deadline passed by commit time.
    await als.exit(() => withoutRequestSignal(() => fn()));
  } catch (err) {
    state.logger().warn('after-commit hook failed', { err: err && err.message });
  }
}

/**
 * Run fn once the OUTERMOST transaction has committed, outside its context (so fn may open its
 * own); never after a rollback. Outside a transaction it runs now. For side effects that can't
 * be rolled back, like deleting a file the committed rows no longer reference (A39, A4.21).
 */
function afterCommit(fn) {
  const scope = activeScope();
  if (scope && scope.hooks) {
    scope.hooks.push(fn);
    return Promise.resolve();
  }
  return runHook(fn);
}

/**
 * Run fn inside a tenant transaction. Re-entrant for the same tenant.
 * @param {{ tenantId: number }} ctx
 */
function withTransaction(ctx, fn) {
  if (!ctx || !Number.isSafeInteger(ctx.tenantId) || ctx.tenantId <= 0) {
    return Promise.reject(new Error('withTransaction requires ctx.tenantId (positive integer)'));
  }
  return run({ tenantId: ctx.tenantId, system: false }, fn);
}

/**
 * Run fn with the RLS Bypass key set. Every call is logged with its reason.
 * @param {string} reason short, grep-able reason, e.g. 'auth:login-lookup'
 * @param {{ level?: 'info'|'debug' }} [opts] A56: hot, routine lookups (host → tenant) log at debug
 */
function withSystemContext(reason, fn, { level = 'info' } = {}) {
  if (typeof reason !== 'string' || !reason.trim()) {
    return Promise.reject(new Error('withSystemContext requires a reason'));
  }
  state.logger()[level === 'debug' ? 'debug' : 'info']('rls bypass', { reason });
  return run({ tenantId: null, system: true, reason }, fn);
}

/**
 * A4.20: a NEW tenant transaction even when one is open around the caller, and outside the
 * request signal (it runs after the client has gone or the deadline has passed). For bookkeeping
 * that must commit on its own, such as finalising or releasing an idempotency key from res.end:
 * joining the handler's transaction would tie the key to a commit or rollback it can't see.
 */
function withDetachedTransaction(ctx, fn) {
  return als.exit(() => withoutRequestSignal(() => withTransaction(ctx, fn)));
}

module.exports = {
  withTransaction,
  withSystemContext,
  withDetachedTransaction,
  currentTransaction,
  activeScope,
  afterCommit,
};
