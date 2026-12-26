'use strict';
// In-memory stand-in for @cbp/db in route/service unit tests (jest.mock('@cbp/db', () =>
// require('./fakeDb').createFakeDb(specs))). Same semantics the services rely on: tenant filter
// in where, Op.or / Op.and / Op.like (with [x] escapes) / Op.in / Op.ne, unique keys → UniqueConstraintError naming
// the constraint, RowVersion bumped on every write. Calls are counted for query-count tests.
// withTransaction/withSystemContext roll every model back when the outermost fn throws, and
// __log records each call with its lock hint (call-order tests for the LOCK pattern).
// A61: like the real tenant guard (packages/db/src/tenantGuard.js), every model call throws
// outside withTransaction/withSystemContext; on a tenant model `where` must carry TenantId (or a
// skipTenantCheck reason under withSystemContext) matching the transaction's tenant; create
// values must carry that tenant; update may not change it. Global masters are unguarded, as in
// the real models. Which models are tenant-owned is read
// from the real model definitions (fake-only models default to TenantId unless listed in
// opts.global). Raw SQL with no __setSql handler throws instead of returning [].
// The real-database versions of these tests are *.int.test.js.

/**
 * @param {Record<string, Record<string, string[]>>} specs model name → { constraint: columns }
 * @param {{ assoc?: Record<string, Record<string, [string, string]>> }} [opts] model →
 *   association name → [child model, foreign key]; required includes filter like a semi-join
 */
function createFakeDb(specs, opts = {}) {
  const assoc = opts.assoc || {};
  const { Op, UniqueConstraintError, QueryTypes, literal } = require('sequelize');
  const { AsyncLocalStorage } = require('node:async_hooks');
  const als = new AsyncLocalStorage();
  const realColumns = tenantColumns();
  const global = new Set(opts.global || []);
  const columnOf = (name) =>
    global.has(name) ? null : Object.hasOwn(realColumns, name) ? realColumns[name] : 'TenantId';
  // A route turns a thrown guard error into a 500, which a test expecting an error status could
  // miss; every violation is also recorded and fails the test that caused it (afterEach below).
  const violations = [];
  const fail = (msg) => {
    const err = new Error(`fakeDb: ${msg}`);
    err.name = 'TenantGuardError';
    violations.push(err.message);
    throw err;
  };
  if (typeof afterEach === 'function' && !opts.allowViolations)
    afterEach(() => {
      const seen = violations.splice(0);
      if (seen.length) throw new Error(`fakeDb guard violations in this test:\n${seen.join('\n')}`);
    });
  /** Mirrors assertTransaction + assertWhere + the create/update checks of the real guard. */
  function guard(name, op, { where, options, values } = {}) {
    // Global masters carry no guard in the real models either (no TenantId, no RLS).
    const col = columnOf(name);
    if (!col) return;
    const s = als.getStore();
    if (!s) fail(`${name}.${op} outside withTransaction/withSystemContext`);
    if (where !== undefined) {
      const reason = options && options.skipTenantCheck;
      if (reason !== undefined) {
        if (typeof reason !== 'string' || !reason.trim())
          fail(`${name}.${op}: skipTenantCheck needs a reason`);
        if (!s.system) fail(`${name}.${op}: skipTenantCheck outside withSystemContext`);
      } else {
        if (!where || !Object.hasOwn(where, col) || where[col] === undefined)
          fail(`${name}.${op}: where lacks ${col}; use withTenant(ctx, where)`);
        if (!s.system && where[col] !== s.tenantId)
          fail(`${name}.${op}: ${col} does not match the transaction's tenant`);
      }
    }
    if (values && op === 'update') {
      if (Object.hasOwn(values, col) && (s.system || values[col] !== s.tenantId))
        fail(`${name}.update: ${col} cannot be changed`);
    } else if (values && !s.system && values[col] !== s.tenantId) {
      fail(`${name}.${op}: row ${col} does not match the transaction's tenant`);
    }
  }
  const Literal = literal('x').constructor;
  const calls = { n: 0 };
  const log = [];
  const note = (model, op, opts) => log.push({ model, op, hint: (opts && opts.tableHint) || null });
  let rv = 1;
  const nextRv = () => {
    const b = Buffer.alloc(8);
    b.writeUInt32BE(rv++, 4);
    return b;
  };
  const likeToRegex = (p) =>
    new RegExp(
      `^${p.replace(/\[(.)\]|([%_])|([.*+?^${}()|\\/])/g, (m, lit, wild, meta) => {
        if (lit) return lit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (wild) return wild === '%' ? '.*' : '.';
        return `\\${meta}`;
      })}$`,
      'i',
    );
  const isNil = (v) => v === null || v === undefined;
  function matches(row, where) {
    for (const key of Object.keys(where)) {
      const want = where[key];
      const have = row[key];
      if (Buffer.isBuffer(want)) {
        if (!Buffer.isBuffer(have) || !want.equals(have)) return false;
      } else if (want && typeof want === 'object') {
        if (want[Op.like] !== undefined && !likeToRegex(want[Op.like]).test(String(have ?? ''))) return false;
        if (want[Op.in] !== undefined && !want[Op.in].includes(have)) return false;
        if (want[Op.ne] !== undefined && (want[Op.ne] === null ? isNil(have) : have === want[Op.ne]))
          return false;
        const cmp = (v) => (v instanceof Date ? v.getTime() : v);
        if (want[Op.lt] !== undefined && !(!isNil(have) && cmp(have) < cmp(want[Op.lt]))) return false;
        if (want[Op.lte] !== undefined && !(!isNil(have) && cmp(have) <= cmp(want[Op.lte]))) return false;
        if (want[Op.gt] !== undefined && !(!isNil(have) && cmp(have) > cmp(want[Op.gt]))) return false;
        if (want[Op.gte] !== undefined && !(!isNil(have) && cmp(have) >= cmp(want[Op.gte]))) return false;
        if (want instanceof Date && !(have instanceof Date && have.getTime() === want.getTime()))
          return false;
      } else if (typeof want === 'string' && typeof have === 'number') {
        // a BIGINT travels as a string (SQL Server compares by value)
        if (String(have) !== want) return false;
      } else if (want === null ? !isNil(have) : have !== want) return false;
    }
    const ors = where[Op.or];
    if (ors && !ors.some((w) => matches(row, w))) return false;
    const ands = where[Op.and];
    if (ands && !ands.every((w) => matches(row, w))) return false;
    return true;
  }
  const wrap = (r) => ({ ...r, get: () => ({ ...r }) });
  /** Required hasMany includes: keep rows that have a matching child (attributes: [] only). */
  function includeOk(name, row, include) {
    for (const inc of include || []) {
      if (!inc.required) continue;
      const [child, fk] = assoc[name][inc.association];
      if (!models[child].rows.some((c) => c[fk] === row.Id && matches(c, inc.where || {}))) return false;
    }
    return true;
  }
  function fakeModel(name, unique) {
    const rows = [];
    let id = 1;
    // Rows seeded straight into `rows` by tests keep their ids; new ids come after them.
    const nextId = () => {
      id = Math.max(id, ...rows.map((r) => r.Id + 1));
      return id++;
    };
    const clash = (cand, self) => {
      for (const [constraint, cols] of Object.entries(unique)) {
        const hit = rows.find((r) => r !== self && cols.every((c) => r[c] === cand[c]));
        if (hit)
          throw new UniqueConstraintError({
            parent: { message: `Violation of UNIQUE KEY constraint '${constraint}'.` },
          });
      }
    };
    return {
      name,
      rows,
      async findAndCountAll(options) {
        const { where, limit, offset, order, include } = options;
        guard(name, 'findAndCountAll', { where, options });
        calls.n += 2; // COUNT + SELECT
        note(name, 'findAndCountAll');
        const hit = rows.filter((r) => matches(r, where) && includeOk(name, r, include));
        const [[col, dir]] = order;
        hit.sort(
          (a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : a.Id - b.Id) * (dir === 'DESC' ? -1 : 1),
        );
        return { count: hit.length, rows: hit.slice(offset, offset + limit).map(wrap) };
      },
      async findOne(opts) {
        const { where } = opts;
        guard(name, 'findOne', { where, options: opts });
        calls.n += 1;
        note(name, 'findOne', opts);
        const hit = rows.filter((x) => matches(x, where) && includeOk(name, x, opts.include));
        if (opts.order && opts.order[0]) {
          const [[col, dir]] = opts.order;
          const v = (x) => (x[col] instanceof Date ? x[col].getTime() : x[col]);
          hit.sort((a, c) => (v(a) > v(c) ? 1 : v(a) < v(c) ? -1 : 0) * (dir === 'DESC' ? -1 : 1));
        }
        return hit[0] ? wrap(hit[0]) : null;
      },
      async findAll(opts) {
        const { where, order } = opts;
        guard(name, 'findAll', { where, options: opts });
        calls.n += 1;
        note(name, 'findAll', opts);
        const hit = rows.filter((r) => matches(r, where) && includeOk(name, r, opts.include));
        if (order && order[0]) {
          // A literal CASE WHEN <Col> IS NULL THEN 0 ELSE 1 END sorts nulls first.
          const keys = order.map(([col, dir]) => {
            const nulls =
              col instanceof Literal && /^CASE WHEN (\w+) IS NULL THEN 0 ELSE 1 END$/.exec(col.val);
            if (col instanceof Literal && !nulls) fail(`${name}.findAll: unsupported ORDER BY ${col.val}`);
            const val = nulls ? (r) => (isNil(r[nulls[1]]) ? 0 : 1) : (r) => r[col];
            return [val, dir === 'DESC' ? -1 : 1];
          });
          const by = (a, c) => {
            for (const [val, sign] of keys) {
              if (val(a) > val(c)) return sign;
              if (val(a) < val(c)) return -sign;
            }
            return 0;
          };
          hit.sort(by);
        }
        return hit.map(wrap);
      },
      async destroy(options) {
        const { where } = options;
        guard(name, 'destroy', { where, options });
        calls.n += 1;
        note(name, 'destroy');
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) if (matches(rows[i], where)) rows.splice(i, 1);
        return before - rows.length;
      },
      async bulkCreate(list) {
        for (const values of list) guard(name, 'bulkCreate', { values });
        calls.n += 1;
        note(name, 'bulkCreate');
        const out = [];
        for (const values of list) {
          const now = new Date();
          const row = { Id: nextId(), ...values, RowVersion: nextRv(), CreatedAtUtc: now, UpdatedAtUtc: now };
          clash(row, null);
          rows.push(row);
          out.push(wrap(row));
        }
        return out;
      },
      async create(values) {
        guard(name, 'create', { values });
        calls.n += 1;
        note(name, 'create');
        const now = new Date();
        const row = { Id: nextId(), ...values, RowVersion: nextRv(), CreatedAtUtc: now, UpdatedAtUtc: now };
        clash(row, null);
        rows.push(row);
        return wrap(row);
      },
      async update(values, options) {
        const { where, returning } = options;
        guard(name, 'update', { where, options, values });
        calls.n += 1;
        note(name, 'update');
        const hit = rows.filter((r) => matches(r, where));
        for (const r of hit) {
          // literal('<Col> + 1') (TokenVersion bumps) is evaluated against the row.
          const applied = Object.fromEntries(
            Object.entries(values).map(([k, v]) => {
              const m = v instanceof Literal && /^(\w+) \+ (\d+)$/.exec(String(v.val));
              return [k, m ? Number(r[m[1]] || 0) + Number(m[2]) : v];
            }),
          );
          clash({ ...r, ...applied }, r);
          Object.assign(r, applied, { RowVersion: nextRv(), UpdatedAtUtc: new Date() });
        }
        // returning (OUTPUT INSERTED): [count, rows] as Sequelize gives it on SQL Server.
        return returning ? [hit.length, hit.map(wrap)] : [hit.length];
      },
    };
  }
  const models = Object.fromEntries(Object.entries(specs).map(([n, u]) => [n, fakeModel(n, u)]));
  const txns = [];
  let sqlHandler = null;
  let depth = 0;
  let hooks = [];
  /** Outermost transaction: snapshot every table, restore it if fn throws (rollback). */
  async function inTxn(store, fn) {
    const cur = als.getStore();
    // A nested tenant transaction joins only its own tenant (the real one would run under the
    // outer session context).
    if (cur && !cur.system && !store.system && cur.tenantId !== store.tenantId)
      fail(`nested withTransaction for tenant ${store.tenantId} inside tenant ${cur.tenantId}`);
    if (depth > 0) return als.run(store, fn);
    const snap = Object.values(models).map((m) => [m.rows, m.rows.map((r) => ({ ...r }))]);
    depth += 1;
    hooks = [];
    let result;
    try {
      result = await als.run(store, fn);
    } catch (err) {
      for (const [rows, copy] of snap) rows.splice(0, rows.length, ...copy);
      hooks = [];
      throw err;
    } finally {
      depth -= 1;
    }
    // committed: after-commit hooks, outside the transaction (like @cbp/db; failures only log)
    const run = hooks;
    hooks = [];
    for (const h of run)
      await Promise.resolve()
        .then(h)
        .catch(() => {});
    return result;
  }
  return {
    Op,
    literal,
    QueryTypes,
    UniqueConstraintError,
    __calls: calls,
    __models: models,
    __txns: txns,
    __log: log,
    __violations: violations,
    getModels: () => models,
    // Raw SQL: tests install a handler (sql, options, models) → rows. Without one, a query is a
    // test bug (A61): it throws rather than returning [] and passing by accident.
    __setSql: (fn) => {
      sqlHandler = fn;
    },
    getSequelize: () => ({
      query: async (sql, options = {}) => {
        const s = als.getStore();
        if (!s) fail('raw query outside withTransaction/withSystemContext');
        const r = options.replacements || options.bind;
        if (
          !s.system &&
          r &&
          typeof r === 'object' &&
          Object.hasOwn(r, 'tenantId') &&
          r.tenantId !== s.tenantId
        )
          fail("raw query :tenantId does not match the transaction's tenant");
        if (!sqlHandler) fail(`unexpected raw query with no __setSql handler: ${String(sql).slice(0, 80)}`);
        calls.n += 1;
        note('sql', 'query', { tableHint: null });
        return sqlHandler(sql, options, models);
      },
    }),
    withTenant: (ctx, where) => ({ ...where, TenantId: ctx.tenantId }),
    // The real cinema-scope helpers (pure functions over ctx).
    ...(() => {
      const { cinemaScope, inCinemaScope } = require('../../../packages/db/src/tenantGuard');
      return { cinemaScope, inCinemaScope };
    })(),
    // Nothing connected unless a test passes deps.procedures (the real adapter: packages/db/tests).
    createClientProcedures: () => ({ hasTax: false, hasRebate: false }),
    LOCK: require('../../../packages/db/src/locks').LOCK,
    // The real request-signal helpers (A5.2): pure AsyncLocalStorage, no database.
    ...(() => {
      const {
        withRequestSignal,
        checkRequestSignal,
        withoutRequestSignal,
      } = require('../../../packages/db/src/requestSignal');
      return { withRequestSignal, checkRequestSignal, withoutRequestSignal };
    })(),
    // Truthy inside a transaction, as booking-core checks.
    currentTransaction: () => als.getStore(),
    withTransaction: async (ctx, fn) => {
      txns.push(ctx.tenantId);
      return inTxn({ tenantId: ctx.tenantId, system: false }, fn);
    },
    // A4.20: the fake has no CLS to leave; a detached transaction is just another transaction.
    withDetachedTransaction: async (ctx, fn) => {
      txns.push(ctx.tenantId);
      return als.run(undefined, () => inTxn({ tenantId: ctx.tenantId, system: false }, fn));
    },
    withSystemContext: async (reason, fn) => inTxn({ tenantId: null, system: true }, fn),
    // The real retry helpers: deadlocks don't happen in memory, but a test can throw a 1205.
    ...(() => {
      const { withDeadlockRetry, isDeadlock } = require('../../../packages/db/src/retry');
      const { isDbUnavailable } = require('../../../packages/db/src/unavailable');
      return { withDeadlockRetry, isDeadlock, isDbUnavailable };
    })(),
    afterCommit: async (fn) => {
      if (depth > 0) hooks.push(fn);
      else
        await Promise.resolve()
          .then(fn)
          .catch(() => {});
    },
  };
}

/** Model name → tenant column ('TenantId', or 'Id' for Tenant; absent for global masters), read
 * from the real definitions on a Sequelize instance that never connects. */
let cachedColumns;
function tenantColumns() {
  if (cachedColumns) return cachedColumns;
  const { Sequelize } = require('sequelize');
  const { defineModels } = require('../../../packages/db/src/models');
  const s = new Sequelize('fake', 'fake', 'fake', { dialect: 'mssql', logging: false });
  defineModels(s);
  cachedColumns = Object.fromEntries(
    Object.values(s.models)
      .filter((m) => m.tenantColumn)
      .map((m) => [m.name, m.tenantColumn]),
  );
  // Global masters are known too: an empty entry means "no tenant column".
  for (const m of Object.values(s.models)) if (!m.tenantColumn) cachedColumns[m.name] = null;
  return cachedColumns;
}

module.exports = { createFakeDb };
