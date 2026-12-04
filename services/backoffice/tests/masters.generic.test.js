'use strict';
// Generic master pattern (M1), run once against a test master config. The DB is an in-memory
// fake with the same semantics the service relies on: tenant filter in where, Op.or/Op.like/
// Op.in, unique keys → UniqueConstraintError naming the constraint, RowVersion bumped on write.
// The same cases against SQL Server live in masters.int.test.js.
jest.mock('@cbp/db', () => {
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
      } else if (have !== want) return false;
    }
    const ors = where[Op.or];
    if (ors && !ors.some((w) => matches(row, w))) return false;
    return true;
  }
  const wrap = (r) => ({ ...r, get: () => ({ ...r }) });
  function fakeModel(name, unique) {
    const rows = [];
    let id = 1;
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
      async create(values) {
        calls.n += 1;
        const now = new Date();
        const row = { Id: id++, ...values, RowVersion: nextRv(), CreatedAtUtc: now, UpdatedAtUtc: now };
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
  const models = {
    Widget: fakeModel('Widget', { UQ_Widget_TenantId_Code: ['TenantId', 'Code'] }),
    Parent: fakeModel('Parent', {}),
  };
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
    withTransaction: async (ctx, fn) => {
      txns.push(ctx.tenantId);
      return fn();
    },
    withSystemContext: async (reason, fn) => fn(),
  };
});
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const Joi = require('joi');
const request = require('supertest');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { buildApp } = require('@cbp/common/http/buildApp');
const { authenticate, tenantContext, authorize } = require('@cbp/common/auth/middleware');
const { UnauthenticatedError } = require('@cbp/common/errors');
const { defineMaster } = require('../src/masters/defineMaster');
const { createMasterService } = require('../src/masters/createMasterService');
const { createMasterRouter } = require('../src/masters/createMasterRouter');
const { masterPaths, masterSchemas } = require('../src/masters/openapi');
const f = require('../src/masters/fields');
const { tokens, makeEnv } = require('./helpers');

const config = defineMaster({
  key: 'widgets',
  model: 'Widget',
  entity: 'Widget',
  plural: 'Widgets',
  defaultSort: 'name',
  fields: {
    name: { column: 'Name', schema: f.name(50), required: true, search: true, sort: true },
    code: { column: 'Code', schema: f.code(10), required: true, search: true, sort: true },
    colorHex: { column: 'ColorHex', schema: f.hexColor() },
    parentId: { column: 'ParentId', schema: f.id(), filter: true, ref: { model: 'Parent', scope: 'tenant' } },
  },
  unique: { UQ_Widget_TenantId_Code: 'code' },
});

const perms = (actions) => ({ Masters: actions });
const principals = {
  1: { userId: 1, tenantId: 10, roles: ['tenant_admin'], permissions: perms(['delete', 'edit', 'read']) },
  2: { userId: 2, tenantId: 10, roles: ['viewer'], permissions: perms(['read']) },
  3: { userId: 3, tenantId: 10, roles: ['box_office'], permissions: { Bookings: ['read'] } },
  4: { userId: 4, tenantId: 20, roles: ['tenant_admin'], permissions: perms(['delete', 'edit', 'read']) },
};
const [ADMIN_A, VIEWER_A, BOX_A, ADMIN_B] = [1, 2, 3, 4].map((i) => principals[i]);
const bearer = (p) =>
  `Bearer ${tokens.signAccess({ userId: p.userId, tenantId: p.tenantId, typ: 'staff', aud: 'staff' }).token}`;

function makeTestApp() {
  const auth = authenticate({
    tokens,
    loadPrincipal: async (c) => {
      const p = principals[c.userId];
      if (!p) throw new UnauthenticatedError();
      return { ...p, cinemaIds: null };
    },
  });
  const service = createMasterService(config);
  return buildApp({
    env: makeEnv(),
    limits: { global: { limit: 100000 } },
    mount(app) {
      app.use(
        '/api/admin/masters/widgets',
        createMasterRouter({
          service,
          readGuard: [auth, tenantContext(), authorize('Masters', 'read')],
          editGuard: [auth, tenantContext(), authorize('Masters', 'edit')],
        }),
      );
    },
  });
}

const BASE = '/api/admin/masters/widgets';
let app;
beforeEach(() => {
  for (const m of Object.values(db.__models)) m.rows.length = 0;
  db.__models.Parent.rows.push(
    { Id: 501, TenantId: 10, IsActive: true },
    { Id: 502, TenantId: 20, IsActive: true },
    { Id: 503, TenantId: 10, IsActive: false },
  );
  audit.mockClear();
  app = makeTestApp();
});

const create = (p, body) => request(app).post(BASE).set('Authorization', bearer(p)).send(body);

describe('generic master: auth and validation', () => {
  test('401 without a token', async () => {
    expect((await request(app).get(BASE)).status).toBe(401);
  });

  test('403 without Masters:read; 403 on writes with read only', async () => {
    expect((await request(app).get(BASE).set('Authorization', bearer(BOX_A))).status).toBe(403);
    expect((await request(app).get(BASE).set('Authorization', bearer(VIEWER_A))).status).toBe(200);
    const res = await create(VIEWER_A, { name: 'X', code: 'X' });
    expect(res.status).toBe(403);
    expect(db.__models.Widget.rows).toHaveLength(0);
  });

  test.each([
    ['missing name', { code: 'A1' }, 'body.name'],
    ['bad code', { name: 'A', code: 'a b' }, 'body.code'],
    ['bad colour', { name: 'A', code: 'A1', colorHex: 'red' }, 'body.colorHex'],
    ['parent id out of range', { name: 'A', code: 'A1', parentId: 0 }, 'body.parentId'],
  ])('400: %s', async (_n, body, path) => {
    const res = await create(ADMIN_A, body);
    expect(res.status).toBe(400);
    expect(res.body.error.details.map((d) => d.path)).toContain(path);
  });

  test.each([
    ['?sort=password', 'query.sort'],
    ['?pageSize=101', 'query.pageSize'],
    ['?isActive=maybe', 'query.isActive'],
  ])('400 list query %s', async (qs, path) => {
    const res = await request(app).get(`${BASE}${qs}`).set('Authorization', bearer(ADMIN_A));
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toBe(path);
  });

  test('TenantId comes from the principal; client-sent tenantId/isActive/id are stripped', async () => {
    const res = await create(ADMIN_A, {
      name: ' Gold ',
      code: 'gold',
      tenantId: 20,
      id: 99,
      isActive: false,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Gold', code: 'GOLD', colorHex: null, isActive: true });
    expect(db.__models.Widget.rows[0]).toMatchObject({ TenantId: 10, CreatedBy: 1, IsActive: true });
    expect(res.body.rowVersion).toMatch(/^[A-Za-z0-9+/]{11}=$/);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 10 }),
      expect.objectContaining({ action: 'MASTER_CREATED', entity: 'Widget' }),
    );
  });

  test('a ref to another tenant’s or an inactive row → 400 on the field', async () => {
    for (const parentId of [502, 503, 999]) {
      const res = await create(ADMIN_A, { name: 'A', code: `A${parentId}`, parentId });
      expect(res.status).toBe(400);
      expect(res.body.error.details).toEqual([expect.objectContaining({ path: 'body.parentId' })]);
    }
    expect((await create(ADMIN_A, { name: 'A', code: 'OK', parentId: 501 })).status).toBe(201);
  });
});

describe('generic master: tenancy, concurrency, uniqueness', () => {
  test('tenant B gets 404 for tenant A’s row on get, update, activate, deactivate', async () => {
    const a = (await create(ADMIN_A, { name: 'A', code: 'A' })).body;
    const asB = (r) => r.set('Authorization', bearer(ADMIN_B));
    expect((await asB(request(app).get(`${BASE}/${a.id}`))).status).toBe(404);
    expect(
      (
        await asB(request(app).put(`${BASE}/${a.id}`)).send({
          name: 'B',
          code: 'B',
          rowVersion: a.rowVersion,
        })
      ).status,
    ).toBe(404);
    for (const verb of ['activate', 'deactivate']) {
      const res = await asB(request(app).post(`${BASE}/${a.id}/${verb}`)).send({ rowVersion: a.rowVersion });
      expect(res.status).toBe(404);
    }
    const list = await asB(request(app).get(BASE));
    expect(list.body).toMatchObject({ items: [], total: 0 });
    expect(db.__models.Widget.rows[0]).toMatchObject({ Name: 'A', IsActive: true });
  });

  test('update with an old rowVersion → 409 STALE_WRITE; nothing changes', async () => {
    const a = (await create(ADMIN_A, { name: 'A', code: 'A' })).body;
    const put = (body) =>
      request(app).put(`${BASE}/${a.id}`).set('Authorization', bearer(ADMIN_A)).send(body);
    const first = await put({ name: 'A2', code: 'A', rowVersion: a.rowVersion });
    expect(first.status).toBe(200);
    expect(first.body.rowVersion).not.toBe(a.rowVersion);
    const second = await put({ name: 'A3', code: 'A', rowVersion: a.rowVersion });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('STALE_WRITE');
    expect(db.__models.Widget.rows[0].Name).toBe('A2');
    const toggle = await request(app)
      .post(`${BASE}/${a.id}/deactivate`)
      .set('Authorization', bearer(ADMIN_A))
      .send({ rowVersion: a.rowVersion });
    expect(toggle.status).toBe(409);
  });

  test('update without rowVersion → 400', async () => {
    const a = (await create(ADMIN_A, { name: 'A', code: 'A' })).body;
    const res = await request(app)
      .put(`${BASE}/${a.id}`)
      .set('Authorization', bearer(ADMIN_A))
      .send({ name: 'x', code: 'A' });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toBe('body.rowVersion');
  });

  test('duplicate code → 409 DUPLICATE naming the field; same code in another tenant is fine', async () => {
    await create(ADMIN_A, { name: 'A', code: 'A' });
    const dup = await create(ADMIN_A, { name: 'Other', code: 'a' });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'code' } });
    expect((await create(ADMIN_B, { name: 'A', code: 'A' })).status).toBe(201);
  });

  test('deactivate then activate toggles IsActive, audits, never deletes', async () => {
    const a = (await create(ADMIN_A, { name: 'A', code: 'A' })).body;
    const off = await request(app)
      .post(`${BASE}/${a.id}/deactivate`)
      .set('Authorization', bearer(ADMIN_A))
      .send({ rowVersion: a.rowVersion });
    expect(off.body.isActive).toBe(false);
    const on = await request(app)
      .post(`${BASE}/${a.id}/activate`)
      .set('Authorization', bearer(ADMIN_A))
      .send({ rowVersion: off.body.rowVersion });
    expect(on.body.isActive).toBe(true);
    expect(db.__models.Widget.rows).toHaveLength(1);
    expect(audit.mock.calls.map((c) => c[1].action)).toEqual([
      'MASTER_CREATED',
      'MASTER_DEACTIVATED',
      'MASTER_ACTIVATED',
    ]);
  });
});

describe('generic master: list', () => {
  beforeEach(async () => {
    for (let i = 1; i <= 30; i += 1) {
      await create(ADMIN_A, {
        name: `Widget ${String(i).padStart(2, '0')}`,
        code: `W${i}`,
        parentId: i % 2 ? 501 : null,
      });
    }
    await create(ADMIN_A, { name: '100% cotton', code: 'PCT' });
  });

  test('paginates, sorts by allow-listed keys, searches with LIKE wildcards escaped, filters', async () => {
    const get = (qs) => request(app).get(`${BASE}${qs}`).set('Authorization', bearer(ADMIN_A));
    const page = await get('?page=2&pageSize=10&sort=-name');
    expect(page.body).toMatchObject({ page: 2, pageSize: 10, total: 31 });
    expect(page.body.items[0].name).toBe('Widget 20');
    expect((await get('?q=100%25')).body.items.map((w) => w.code)).toEqual(['PCT']);
    expect((await get('?q=_')).body.total).toBe(0); // "_" is literal, not a wildcard
    expect((await get('?parentId=501')).body.total).toBe(15);
    expect((await get('?isActive=false')).body.total).toBe(0);
  });

  test('query count does not grow with page size', async () => {
    const count = async (size) => {
      db.__calls.n = 0;
      await request(app).get(`${BASE}?pageSize=${size}`).set('Authorization', bearer(ADMIN_A));
      return db.__calls.n;
    };
    expect(await count(1)).toBe(await count(100));
    expect(await count(100)).toBe(2);
  });
});

test('OpenAPI is generated from the same schemas (required fields, patterns, operationIds)', () => {
  const schemas = masterSchemas(config);
  expect(schemas.WidgetInput.required).toEqual(['name', 'code']);
  expect(schemas.WidgetInput.properties.code.pattern).toBe('^[A-Z0-9][A-Z0-9_-]*$');
  expect(schemas.WidgetUpdate.required).toContain('rowVersion');
  const paths = masterPaths({ config, basePath: BASE, tag: 'Masters' });
  expect(paths[BASE].get.operationId).toBe('listWidgets');
  expect(paths[`${BASE}/{id}/deactivate`].post.operationId).toBe('deactivateWidget');
  expect(paths[BASE].get.parameters.map((p) => p.name)).toEqual(
    expect.arrayContaining(['page', 'pageSize', 'sort', 'q', 'isActive', 'parentId']),
  );
  expect(Joi.isSchema(config.schemas.update.body.rowVersion)).toBe(true);
});
