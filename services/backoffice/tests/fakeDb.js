'use strict';
// In-memory stand-in for @cbp/db in route/service unit tests (jest.mock('@cbp/db', () =>
// require('./fakeDb').createFakeDb(specs))). Same semantics the services rely on: tenant filter
// in where, Op.or / Op.and / Op.like (with [x] escapes) / Op.in / Op.ne, unique keys → UniqueConstraintError naming
// the constraint, RowVersion bumped on every write. Calls are counted for query-count tests.
// withTransaction/withSystemContext roll every model back when the outermost fn throws, and
// __log records each call with its lock hint (call-order tests for the LOCK pattern).
// The real-database versions of these tests are *.int.test.js.

/**
 * @param {Record<string, Record<string, string[]>>} specs model name → { constraint: columns }
 * @param {{ assoc?: Record<string, Record<string, [string, string]>> }} [opts] model →
 *   association name → [child model, foreign key]; required includes filter like a semi-join
 */
function createFakeDb(specs, opts = {}) {
  const assoc = opts.assoc || {};
  const { Op, UniqueConstraintError, QueryTypes, literal } = require('sequelize');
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
      async findAndCountAll({ where, limit, offset, order, include }) {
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
        calls.n += 1;
        note(name, 'findAll', opts);
        const hit = rows.filter((r) => matches(r, where) && includeOk(name, r, opts.include));
        if (order && order[0]) {
          const [[col, dir]] = order;
          hit.sort((a, c) => (a[col] > c[col] ? 1 : a[col] < c[col] ? -1 : 0) * (dir === 'DESC' ? -1 : 1));
        }
        return hit.map(wrap);
      },
      async destroy({ where }) {
        calls.n += 1;
        note(name, 'destroy');
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) if (matches(rows[i], where)) rows.splice(i, 1);
        return before - rows.length;
      },
      async bulkCreate(list) {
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
        calls.n += 1;
        note(name, 'create');
        const now = new Date();
        const row = { Id: nextId(), ...values, RowVersion: nextRv(), CreatedAtUtc: now, UpdatedAtUtc: now };
        clash(row, null);
        rows.push(row);
        return wrap(row);
      },
      async update(values, { where, returning }) {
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
  async function inTxn(fn) {
    if (depth > 0) return fn();
    const snap = Object.values(models).map((m) => [m.rows, m.rows.map((r) => ({ ...r }))]);
    depth += 1;
    hooks = [];
    let result;
    try {
      result = await fn();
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
    getModels: () => models,
    // Raw SQL: tests install a handler (sql, options, models) → rows; default returns [].
    __setSql: (fn) => {
      sqlHandler = fn;
    },
    getSequelize: () => ({
      query: async (sql, options = {}) => {
        calls.n += 1;
        note('sql', 'query', { tableHint: null });
        return sqlHandler ? sqlHandler(sql, options, models) : [];
      },
    }),
    withTenant: (ctx, where) => ({ ...where, TenantId: ctx.tenantId }),
    // The real cinema-scope helpers (pure functions over ctx).
    ...(() => {
      const { cinemaScope, inCinemaScope } = require('../../../packages/db/src/tenantGuard');
      return { cinemaScope, inCinemaScope };
    })(),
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
    withTransaction: async (ctx, fn) => {
      txns.push(ctx.tenantId);
      return inTxn(fn);
    },
    // A4.20: the fake has no CLS to leave; a detached transaction is just another transaction.
    withDetachedTransaction: async (ctx, fn) => {
      txns.push(ctx.tenantId);
      return inTxn(fn);
    },
    withSystemContext: async (reason, fn) => inTxn(fn),
    afterCommit: async (fn) => {
      if (depth > 0) hooks.push(fn);
      else
        await Promise.resolve()
          .then(fn)
          .catch(() => {});
    },
  };
}

module.exports = { createFakeDb };
