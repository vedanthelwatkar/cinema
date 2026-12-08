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
const { namespace } = require('./cls');
const state = require('./state');

const SET_SQL =
  "EXEC sp_set_session_context @key = N'TenantId', @value = :tenantId; " +
  "EXEC sp_set_session_context @key = N'Bypass', @value = :bypass;";

async function setContext(transaction, tenantId, bypass) {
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
  return state.sequelize().transaction(async (t) => {
    namespace.set('dbScope', Object.freeze({ ...scope, transaction: t }));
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
 */
function withSystemContext(reason, fn) {
  if (typeof reason !== 'string' || !reason.trim()) {
    return Promise.reject(new Error('withSystemContext requires a reason'));
  }
  state.logger().info('rls bypass', { reason });
  return run({ tenantId: null, system: true, reason }, fn);
}

module.exports = { withTransaction, withSystemContext, currentTransaction, activeScope };
