'use strict';
// In-memory stand-in for @cbp/db in route/service unit tests (jest.mock('@cbp/db', () =>
// require('./fakeDb').createFakeDb(specs))). Same semantics the services rely on: tenant filter
// in where, Op.or / Op.and / Op.like (with [x] escapes) / Op.in / Op.ne, unique keys → UniqueConstraintError naming
// the constraint, RowVersion bumped on every write. Calls are counted for query-count tests.
// The real-database versions of these tests are *.int.test.js.

/** @param {Record<string, Record<string, string[]>>} specs model name → { constraint: columns } */
function createFakeDb(specs) {
  const { Op, UniqueConstraintError, QueryTypes } = require('sequelize');
  const calls = { n: 0 };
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
  function matches(row, where) {
    for (const key of Object.keys(where)) {
      const want = where[key];
      const have = row[key];
      if (Buffer.isBuffer(want)) {
        if (!Buffer.isBuffer(have) || !want.equals(have)) return false;
      } else if (want && typeof want === 'object') {
        if (want[Op.like] !== undefined && !likeToRegex(want[Op.like]).test(String(have ?? ''))) return false;
        if (want[Op.in] !== undefined && !want[Op.in].includes(have)) return false;
        if (want[Op.ne] !== undefined && have === want[Op.ne]) return false;
      } else if (have !== want) return false;
    }
    const ors = where[Op.or];
    if (ors && !ors.some((w) => matches(row, w))) return false;
    const ands = where[Op.and];
    if (ands && !ands.every((w) => matches(row, w))) return false;
    return true;
  }
  const wrap = (r) => ({ ...r, get: () => ({ ...r }) });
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
      async findAndCountAll({ where, limit, offset, order }) {
        calls.n += 2; // COUNT + SELECT
        const hit = rows.filter((r) => matches(r, where));
        const [[col, dir]] = order;
        hit.sort(
          (a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : a.Id - b.Id) * (dir === 'DESC' ? -1 : 1),
        );
        return { count: hit.length, rows: hit.slice(offset, offset + limit).map(wrap) };
      },
      async findOne({ where }) {
        calls.n += 1;
        const r = rows.find((x) => matches(x, where));
        return r ? wrap(r) : null;
      },
      async findAll({ where, order }) {
        calls.n += 1;
        const hit = rows.filter((r) => matches(r, where));
        if (order && order[0]) {
          const [[col, dir]] = order;
          hit.sort((a, c) => (a[col] > c[col] ? 1 : a[col] < c[col] ? -1 : 0) * (dir === 'DESC' ? -1 : 1));
        }
        return hit.map(wrap);
      },
      async destroy({ where }) {
        calls.n += 1;
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) if (matches(rows[i], where)) rows.splice(i, 1);
        return before - rows.length;
      },
      async bulkCreate(list) {
        calls.n += 1;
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
        const now = new Date();
        const row = { Id: nextId(), ...values, RowVersion: nextRv(), CreatedAtUtc: now, UpdatedAtUtc: now };
        clash(row, null);
        rows.push(row);
        return wrap(row);
      },
      async update(values, { where }) {
        calls.n += 1;
        const hit = rows.filter((r) => matches(r, where));
        for (const r of hit) {
          clash({ ...r, ...values }, r);
          Object.assign(r, values, { RowVersion: nextRv(), UpdatedAtUtc: new Date() });
        }
        return [hit.length];
      },
    };
  }
  const models = Object.fromEntries(Object.entries(specs).map(([n, u]) => [n, fakeModel(n, u)]));
  const txns = [];
  return {
    Op,
    QueryTypes,
    UniqueConstraintError,
    __calls: calls,
    __models: models,
    __txns: txns,
    getModels: () => models,
    getSequelize: () => ({ query: async () => [] }),
    withTenant: (ctx, where) => ({ ...where, TenantId: ctx.tenantId }),
    // The real cinema-scope helpers (pure functions over ctx).
    ...(() => {
      const { cinemaScope, inCinemaScope } = require('../../../packages/db/src/tenantGuard');
      return { cinemaScope, inCinemaScope };
    })(),
    withTransaction: async (ctx, fn) => {
      txns.push(ctx.tenantId);
      return fn();
    },
    withSystemContext: async (reason, fn) => fn(),
  };
}

module.exports = { createFakeDb };
