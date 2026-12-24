'use strict';
// Generic master pattern (M1), run once against a test master config. The DB is an in-memory
// fake with the same semantics the service relies on: tenant filter in where, Op.or/Op.like/
// Op.in, unique keys → UniqueConstraintError naming the constraint, RowVersion bumped on write.
// The same cases against SQL Server live in masters.int.test.js.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({
    Widget: { UQ_Widget_TenantId_Code: ['TenantId', 'Code'] },
    Parent: {},
  }),
);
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
  1: {
    userId: 1,
    tenantId: 10,
    roles: ['tenant_admin'],
    permissions: perms(['create', 'delete', 'edit', 'read']),
  },
  2: { userId: 2, tenantId: 10, roles: ['viewer'], permissions: perms(['read']) },
  3: { userId: 3, tenantId: 10, roles: ['box_office'], permissions: { Bookings: ['read'] } },
  5: { userId: 5, tenantId: 10, roles: ['adder'], permissions: perms(['create', 'read']) },
  6: { userId: 6, tenantId: 10, roles: ['editor'], permissions: perms(['edit', 'read']) },
  4: {
    userId: 4,
    tenantId: 20,
    roles: ['tenant_admin'],
    permissions: perms(['create', 'delete', 'edit', 'read']),
  },
};
const [ADMIN_A, VIEWER_A, BOX_A, ADMIN_B, ADDER_A, EDITOR_A] = [1, 2, 3, 4, 5, 6].map((i) => principals[i]);
const bearer = (p) =>
  `Bearer ${tokens.signAccess({ userId: p.userId, tenantId: p.tenantId, typ: 'staff', aud: 'staff', tokenVersion: 0 }).token}`;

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
          createGuard: [auth, tenantContext(), authorize('Masters', 'create')],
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

  test('D99: create adds but never changes; edit changes but never adds', async () => {
    expect((await create(EDITOR_A, { name: 'X', code: 'X' })).status).toBe(403);
    const made = await create(ADDER_A, { name: 'X', code: 'X' });
    expect(made.status).toBe(201);
    const { id, rowVersion } = made.body;
    const change = (p) =>
      request(app)
        .put(`${BASE}/${id}`)
        .set('Authorization', bearer(p))
        .send({ name: 'Y', code: 'X', rowVersion });
    const off = (p) =>
      request(app).post(`${BASE}/${id}/deactivate`).set('Authorization', bearer(p)).send({ rowVersion });
    expect((await change(ADDER_A)).status).toBe(403);
    expect((await off(ADDER_A)).status).toBe(403);
    expect((await change(EDITOR_A)).status).toBe(200);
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

describe('foreignKeyError (R6 backstop)', () => {
  const { foreignKeyError } = require('../src/masters/createMasterService');
  const mapped = new Error('mapped');
  const config = { foreignKeys: { FK_Cinema_Brand: () => mapped } };
  const dbErr = (number, message) => Object.assign(new Error(message), { parent: { number, message } });

  test('maps a 547 naming a configured constraint; ignores everything else', () => {
    const msg = 'The UPDATE statement conflicted with the REFERENCE constraint "FK_Cinema_Brand".';
    expect(foreignKeyError(config, dbErr(547, msg))).toBe(mapped);
    expect(
      foreignKeyError(config, dbErr(547, 'conflicted with the REFERENCE constraint "FK_Other".')),
    ).toBeNull();
    expect(foreignKeyError(config, dbErr(2627, msg))).toBeNull();
    expect(foreignKeyError({}, dbErr(547, msg))).toBeNull();
    const sequelizeFk = Object.assign(new Error(msg), { name: 'SequelizeForeignKeyConstraintError' });
    expect(foreignKeyError(config, sequelizeFk)).toBe(mapped);
  });
});

describe('toOpenApi states the same constraints as the validator (A3.5, A77)', () => {
  const Joi = require('joi');
  const { toOpenApi: spec } = require('@cbp/common/http/joiOpenApi');
  test('array min, exact length and unique', () => {
    expect(spec(Joi.array().items(Joi.number()).min(1).max(5).unique())).toMatchObject({
      minItems: 1,
      maxItems: 5,
      uniqueItems: true,
    });
    expect(spec(Joi.array().items(Joi.number()).length(3))).toMatchObject({ minItems: 3, maxItems: 3 });
  });
  test('string exact length', () => {
    expect(spec(Joi.string().length(2))).toMatchObject({ minLength: 2, maxLength: 2 });
  });
  test('positive, greater and less', () => {
    expect(spec(Joi.number().integer().positive())).toMatchObject({ type: 'integer', minimum: 1 });
    expect(spec(Joi.number().positive())).toMatchObject({ minimum: 0, exclusiveMinimum: true });
    expect(spec(Joi.number().greater(0).less(5))).toMatchObject({
      minimum: 0,
      exclusiveMinimum: true,
      maximum: 5,
      exclusiveMaximum: true,
    });
    expect(spec(Joi.number().integer().greater(0))).toMatchObject({ minimum: 1 });
  });
});

describe('dates SQL Server can store and that are on the calendar (A20, A3.2)', () => {
  const ok = (schema, v) => schema.validate(v);
  test('utc(): year 1900 or later, real calendar day and time, any offset', () => {
    for (const bad of [
      '0000-01-01T00:00:00Z',
      '1899-12-31T23:59:59Z',
      '2026-02-31T10:00:00Z',
      '2026-04-31T00:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T10:60:00Z',
      '2026-01-01T10:00:00+15:00',
    ])
      expect({ bad, error: Boolean(ok(f.utc(), bad).error) }).toEqual({ bad, error: true });
    expect(ok(f.utc(), '2028-02-29T10:00:00Z').value).toBe('2028-02-29T10:00:00.000Z');
    expect(ok(f.utc(), '2026-03-01T00:30:00+05:30').value).toBe('2026-02-28T19:00:00.000Z');
    expect(ok(f.utc(), '1900-01-01T00:00:00Z').error).toBeUndefined();
  });
  test('isoDate(): year 1900 or later', () => {
    expect(ok(f.isoDate(), '0000-01-01').error).toBeDefined();
    expect(ok(f.isoDate(), '1899-12-31').error).toBeDefined();
    expect(ok(f.isoDate(), '1900-01-01').error).toBeUndefined();
  });
});

describe('visible text and safe file names (A28, A3.7)', () => {
  const { contentDisposition } = require('../src/services/company.service');
  const platform = require('../src/validators/platform.validators');
  test('text() refuses control characters but keeps line breaks and tabs', () => {
    expect(f.text().validate('a\u0000b').error).toBeDefined();
    expect(f.text().validate('a\u001bb').error).toBeDefined();
    expect(f.text().validate('line one\nline two\tend').error).toBeUndefined();
  });
  test('tenant and admin names are visible text', () => {
    const body = require('joi').object(platform.create.body);
    const base = { code: 'acme', name: 'Acme', admin: { email: 'a@a.test', name: 'Boss', password: 'x' } };
    expect(body.validate({ ...base, name: 'Ac‮me' }).error).toBeDefined();
    expect(body.validate({ ...base, admin: { ...base.admin, name: 'Bo\u0000ss' } }).error).toBeDefined();
    expect(body.validate(base).error).toBeUndefined();
  });
  test('a download name that is only an extension still has a name', () => {
    expect(contentDisposition('.pdf')).toBe(
      `attachment; filename="document.pdf"; filename*=UTF-8''document.pdf`,
    );
    expect(contentDisposition('..hidden')).toContain('filename="hidden.pdf"');
  });
});

test('A27: canonicalZone ignores names inherited from Object.prototype', () => {
  const { canonicalZone } = require('../src/masters/globalMasters');
  expect(canonicalZone('constructor')).toEqual({ ok: false });
  expect(canonicalZone('Asia/Kolkata')).toEqual({ ok: true });
});

describe('adversarial review follow-ups (A28, A20)', () => {
  test('names and text keep joiners Indic and Urdu scripts need; refuse lone surrogates and bidi controls', () => {
    for (const ok of ['क्‍ष', 'ന്‍', 'می‌خواهم', '👨‍💻 Film'])
      expect({ ok, name: f.name(50).validate(ok).error, text: f.text().validate(ok).error }).toEqual({
        ok,
        name: undefined,
        text: undefined,
      });
    for (const bad of ['\uD800PAN', 'PAN\u202Egpj', 'a\u200Bb', 'x\uFEFFy'])
      expect({
        bad,
        name: Boolean(f.name(50).validate(bad).error),
        text: Boolean(f.text().validate(bad).error),
      }).toEqual({
        bad,
        name: true,
        text: true,
      });
  });
  test('utc() treats a lowercase t like T', () => {
    expect(f.utc().validate('2026-12-10t10:00:00Z').value).toBe('2026-12-10T10:00:00.000Z');
  });
});
