'use strict';
// Layer-1 tenant guard for tenant-owned models (tenancy-and-security.md → Layer 1).
// find/count/bulk update/bulk destroy throw unless `where` carries the tenant column, and every
// operation throws when no CLS transaction is active (so RLS session context is always set).
// Escape hatch: the SKIP option with a '<reason>' string; still requires a transaction and,
// for the skip itself, withSystemContext (jobs and /platform/* only).
const { namespace } = require('./cls');

const SKIP = 'skipTenantCheck';

class TenantGuardError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TenantGuardError';
  }
}

function scope() {
  return namespace.get('dbScope');
}

function assertTransaction(model, op, options) {
  const s = scope();
  const t = (options && options.transaction) || namespace.get('transaction');
  if (!t || !s || !s.transaction) {
    throw new TenantGuardError(
      `${model.name}.${op}: no active withTransaction/withSystemContext; tenant data is only touched inside one`,
    );
  }
  // A second, unmanaged transaction would run without the RLS session context.
  if (t !== s.transaction) {
    throw new TenantGuardError(`${model.name}.${op}: transaction is not the one opened by withTransaction`);
  }
}

function assertWhere(model, op, options, column) {
  const reason = options ? options[SKIP] : undefined;
  if (reason !== undefined) {
    const s = scope();
    if (typeof reason !== 'string' || !reason.trim()) {
      throw new TenantGuardError(`${model.name}.${op}: ${SKIP} needs a reason`);
    }
    // Only jobs and /platform/* (system context) may skip the tenant filter.
    if (!s || !s.system) throw new TenantGuardError(`${model.name}.${op}: ${SKIP} outside withSystemContext`);
    return;
  }
  const where = options && options.where;
  const hasKey = where && typeof where === 'object' && Object.prototype.hasOwnProperty.call(where, column);
  const value = hasKey ? where[column] : undefined;
  if (!hasKey || value === undefined) {
    throw new TenantGuardError(`${model.name}.${op}: where lacks ${column}; use withTenant(ctx, where)`);
  }
  const s = scope();
  if (s && !s.system && value !== s.tenantId) {
    throw new TenantGuardError(`${model.name}.${op}: ${column} does not match the transaction's tenant`);
  }
}

function assertInstanceTenant(model, op, instance, column) {
  const s = scope();
  if (s && !s.system && instance.get(column) !== s.tenantId) {
    throw new TenantGuardError(`${model.name}.${op}: row ${column} does not match the transaction's tenant`);
  }
}

/**
 * A3 / A1.2: Sequelize runs find hooks on the root model only. Under the system context (Bypass)
 * RLS no longer filters an included tenant model, so each one must carry its own tenant filter
 * (include.where[column]), or the root query must give a skipTenantCheck reason. In a tenant
 * transaction RLS still filters includes, so nothing more is required there. count(), sum() and
 * the other aggregates never reach that find hook, so they are checked too.
 */
function assertIncludes(model, options, op = 'find') {
  const s = scope();
  if (!s || !s.system || (options && options[SKIP] !== undefined)) return;
  const walk = (includes) => {
    for (const raw of [].concat(includes || [])) {
      // count() and aggregate() see includes before Sequelize expands them: a bare model, or
      // { all: true }, which can't carry a tenant filter.
      if (raw && raw.all)
        throw new TenantGuardError(`${model.name}.${op}: include { all: true } under the system context`);
      const inc = typeof raw === 'function' ? { model: raw } : raw || {};
      const col = inc.model && inc.model.tenantColumn;
      if (col && !(inc.where && typeof inc.where === 'object' && Object.hasOwn(inc.where, col)))
        throw new TenantGuardError(
          `${model.name}.${op}: included ${inc.model.name} lacks ${col} under the system context`,
        );
      walk(inc.include);
    }
  };
  walk(options && options.include);
}

/**
 * @param {import('sequelize').ModelStatic<any>} model
 * @param {string} column 'TenantId' for tenant tables, 'Id' for Tenant itself
 */
function applyTenantGuard(model, column = 'TenantId') {
  model.tenantColumn = column;
  for (const [hook, op] of [
    ['beforeFind', 'find'],
    ['beforeCount', 'count'],
    ['beforeBulkUpdate', 'update'],
    ['beforeBulkDestroy', 'destroy'],
  ]) {
    model.addHook(hook, 'tenantGuard', (options) => {
      assertTransaction(model, op, options);
      assertWhere(model, op, options, column);
      if (op === 'count') assertIncludes(model, options, op);
    });
  }
  model.addHook('beforeFindAfterExpandIncludeAll', 'tenantGuardIncludes', (options) =>
    assertIncludes(model, options),
  );
  // sum/min/max (and count) go through aggregate(); increment/decrement (static, and the instance
  // methods, which call the static one) run an UPDATE with no hooks at all. Same rules (A3). The
  // instance form builds its where from the primary key only, so under a tenant transaction
  // RLS scopes it; under the system context pass { where: { TenantId } } explicitly.
  for (const name of ['aggregate', 'increment']) {
    const original = model[name];
    const optionsAt = name === 'aggregate' ? 2 : 1;
    model[name] = async function guarded(...args) {
      const options = args[optionsAt] || {};
      assertTransaction(model, name, options);
      assertWhere(model, name, options, column);
      if (name === 'aggregate') assertIncludes(model, options, name);
      return original.apply(this, args);
    };
  }
  // A bulk update never moves rows to another tenant (R15). RLS blocks it in a tenant
  // transaction; under the system context (Bypass) nothing else would, so it is refused here
  // even with skipTenantCheck. Setting it to the transaction's own tenant is a no-op and passes.
  model.addHook('beforeBulkUpdate', 'tenantGuardSet', (options) => {
    const values = options.attributes || {};
    if (!Object.prototype.hasOwnProperty.call(values, column)) return;
    const s = scope();
    if (!s || s.system || values[column] !== s.tenantId)
      throw new TenantGuardError(`${model.name}.update: ${column} cannot be changed`);
  });
  model.addHook('beforeUpdate', 'tenantGuard', (instance, options) => {
    // Same rule for a single saved row: under the system context nothing else would stop it.
    if (instance.changed(column))
      throw new TenantGuardError(`${model.name}.save: ${column} cannot be changed`);
    assertTransaction(model, 'save', options);
    assertInstanceTenant(model, 'save', instance, column);
  });
  model.addHook('beforeDestroy', 'tenantGuard', (instance, options) => {
    assertTransaction(model, 'destroy', options);
    assertInstanceTenant(model, 'destroy', instance, column);
  });
  model.addHook('beforeCreate', 'tenantGuard', (instance, options) => {
    assertTransaction(model, 'create', options);
    assertInstanceTenant(model, 'create', instance, column);
  });
  model.addHook('beforeUpsert', 'tenantGuard', (values, options) => {
    assertTransaction(model, 'upsert', options);
    const s = scope();
    if (s && !s.system && values[column] !== s.tenantId) {
      throw new TenantGuardError(`${model.name}.upsert: ${column} does not match the transaction's tenant`);
    }
  });
  model.addHook('beforeBulkCreate', 'tenantGuard', (instances, options) => {
    assertTransaction(model, 'bulkCreate', options);
    for (const i of instances) assertInstanceTenant(model, 'bulkCreate', i, column);
  });
}

/** { ...where, TenantId: ctx.tenantId } */
function withTenant(ctx, where = {}) {
  if (!ctx || !Number.isSafeInteger(ctx.tenantId))
    throw new TenantGuardError('withTenant: ctx.tenantId missing');
  return { ...where, TenantId: ctx.tenantId };
}

/**
 * Cinema restriction (docs/tenancy-and-security.md → Cinema-level restriction).
 * ctx.cinemaIds === null → tenant-wide user: no extra filter. An array → only those cinemas;
 * an empty array matches nothing. Anything else (missing) fails closed: matches nothing.
 * @param {object} ctx
 * @param {string} [column] 'CinemaId' on child tables; 'Id' on dbo.Cinema itself
 */
function cinemaScope(ctx, column = 'CinemaId') {
  const { Op } = require('sequelize');
  if (ctx && ctx.cinemaIds === null) return {};
  const ids = ctx && Array.isArray(ctx.cinemaIds) ? ctx.cinemaIds.filter(Number.isSafeInteger) : [];
  return { [column]: { [Op.in]: ids.length ? ids : [-1] } };
}

/** True when ctx may see cinema `id` (tenant-wide, or the id is in its list). */
function inCinemaScope(ctx, id) {
  if (ctx && ctx.cinemaIds === null) return true;
  return Boolean(ctx && Array.isArray(ctx.cinemaIds) && ctx.cinemaIds.includes(id));
}

module.exports = { applyTenantGuard, withTenant, cinemaScope, inCinemaScope, TenantGuardError };
