'use strict';
// Every tenant master mounted in the real app (auth, permissions, validation) over the fake DB:
// create 201, 400, 403, tenant B 404, duplicate 409. Master-specific rules follow.
jest.mock('@cbp/db', () => {
  const { TENANT_MASTERS } = require('../src/masters/tenantMasters');
  const specs = Object.fromEntries(
    TENANT_MASTERS.map((c) => [
      c.model,
      {
        [`UQ_${c.model}_TenantId_Code`]: ['TenantId', 'Code'],
        ...(c.key === 'areas'
          ? { UQ_Area_TenantId_CityId_Name: ['TenantId', 'CityId', 'Name'] }
          : { [`UQ_${c.model}_TenantId_Name`]: ['TenantId', 'Name'] }),
      },
    ]),
  );
  return require('./fakeDb').createFakeDb({
    ...specs,
    City: {},
    State: {},
    FilmTerritory: {},
    Module: {},
    FilmTerritoryState: { UQ_FilmTerritoryState: ['TenantId', 'FilmTerritoryId', 'StateId'] },
  });
});
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { TENANT_MASTERS } = require('../src/masters/tenantMasters');
const {
  makeApp,
  bearer,
  ADMIN_A,
  BOX_A,
  MGR_A,
  SITE_A,
  ADMIN_B,
  PLATFORM,
  withPrincipal,
} = require('./helpers');

const SAMPLE = {
  areas: { cityId: 1, pincode: '400053' },
  territories: { stateId: 1 },
  'seat-categories': { colorHex: '#e10600', sortOrder: 2 },
  'sales-channels': { channelType: 'OFFLINE', allowedModules: [] },
};
const body = (key, n = 1) => ({ name: `${key} ${n}`, code: `C${n}`, ...(SAMPLE[key] || {}) });

let app;
beforeEach(() => {
  for (const m of Object.values(db.__models)) m.rows.length = 0;
  db.__models.City.rows.push({ Id: 1, StateId: 1, IsActive: true }, { Id: 2, StateId: 1, IsActive: false });
  db.__models.State.rows.push(
    { Id: 1, IsActive: true },
    { Id: 2, IsActive: true },
    { Id: 3, IsActive: false },
  );
  db.__models.Module.rows.push(
    { Id: 1, Code: 'FNB', IsSalesModule: true, IsActive: true },
    { Id: 2, Code: 'TICKETING', IsSalesModule: true, IsActive: true },
    { Id: 3, Code: 'PAYROLL', IsSalesModule: false, IsActive: true },
    { Id: 4, Code: 'PARKING', IsSalesModule: true, IsActive: false },
  );
  audit.mockClear();
  app = makeApp();
});

const as = (p, req) => req.set('Authorization', bearer(p));

describe.each(TENANT_MASTERS.map((c) => [c.key, c]))('%s', (key) => {
  const BASE = `/api/admin/masters/${key}`;

  test('create 201 scoped to the caller’s tenant; list and get return it', async () => {
    const res = await as(ADMIN_A, request(app).post(BASE)).send({ ...body(key), tenantId: 20 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: `${key} 1`, code: 'C1', isActive: true });
    expect(db.__models[TENANT_MASTERS.find((c) => c.key === key).model].rows[0].TenantId).toBe(10);
    expect((await as(ADMIN_A, request(app).get(`${BASE}/${res.body.id}`))).status).toBe(200);
    expect((await as(ADMIN_A, request(app).get(BASE))).body.total).toBe(1);
  });

  test('400 without name and code', async () => {
    const res = await as(ADMIN_A, request(app).post(BASE)).send({});
    expect(res.status).toBe(400);
    expect(res.body.error.details.map((d) => d.path)).toEqual(
      expect.arrayContaining(['body.name', 'body.code']),
    );
  });

  test('403 without Masters permission and for platform admins', async () => {
    expect((await as(BOX_A, request(app).get(BASE))).status).toBe(403);
    expect((await as(BOX_A, request(app).post(BASE)).send(body(key))).status).toBe(403);
    expect((await as(PLATFORM, request(app).get(BASE))).status).toBe(403);
  });

  test('D105: staff limited to some cinemas read it, but every write is 403 and changes nothing', async () => {
    const a = (await as(ADMIN_A, request(app).post(BASE)).send(body(key))).body;
    const before = structuredClone(db.__models[TENANT_MASTERS.find((c) => c.key === key).model].rows);
    // A custom role with Masters:create and edit, held by somebody limited to one cinema.
    const permissions = { Masters: ['read', 'create', 'edit'] };
    await withPrincipal(MGR_A, { cinemaIds: [100], permissions }, async () => {
      expect((await as(MGR_A, request(app).get(`${BASE}/${a.id}`))).status).toBe(200);
      const { rowVersion } = a;
      const refused = [
        await as(MGR_A, request(app).post(BASE)).send(body(key, 2)),
        await as(MGR_A, request(app).put(`${BASE}/${a.id}`)).send({ ...body(key, 2), rowVersion }),
        await as(MGR_A, request(app).post(`${BASE}/${a.id}/deactivate`)).send({ rowVersion }),
        await as(MGR_A, request(app).post(`${BASE}/${a.id}/activate`)).send({ rowVersion }),
      ];
      expect(refused.map((r) => r.status)).toEqual([403, 403, 403, 403]);
      const missing = await as(MGR_A, request(app).put(`${BASE}/9999`)).send({ ...body(key, 2), rowVersion });
      expect(missing.status).toBe(404);
    });
    expect(db.__models[TENANT_MASTERS.find((c) => c.key === key).model].rows).toEqual(before);
  });

  test('tenant B gets 404 for tenant A’s row', async () => {
    const a = (await as(ADMIN_A, request(app).post(BASE)).send(body(key))).body;
    expect((await as(ADMIN_B, request(app).get(`${BASE}/${a.id}`))).status).toBe(404);
    const put = await as(ADMIN_B, request(app).put(`${BASE}/${a.id}`)).send({
      ...body(key, 2),
      rowVersion: a.rowVersion,
    });
    expect(put.status).toBe(404);
    const off = await as(ADMIN_B, request(app).post(`${BASE}/${a.id}/deactivate`)).send({
      rowVersion: a.rowVersion,
    });
    expect(off.status).toBe(404);
  });

  test('duplicate code → 409 DUPLICATE { field: code }; duplicate name → { field: name }', async () => {
    await as(ADMIN_A, request(app).post(BASE)).send(body(key, 1));
    const dupCode = await as(ADMIN_A, request(app).post(BASE)).send({ ...body(key, 2), code: 'c1' });
    expect(dupCode.status).toBe(409);
    expect(dupCode.body.error.details).toEqual({ field: 'code' });
    const dupName = await as(ADMIN_A, request(app).post(BASE)).send({ ...body(key, 3), name: `${key} 1` });
    expect(dupName.body.error.details).toEqual({ field: 'name' });
  });
});

describe('master-specific rules', () => {
  test('N12: the same area name is allowed in another city', async () => {
    db.__models.City.rows.push({ Id: 3, StateId: 1, IsActive: true });
    const add = (code, cityId) =>
      as(ADMIN_A, request(app).post('/api/admin/masters/areas')).send({ name: 'MG Road', code, cityId });
    expect((await add('A1', 1)).status).toBe(201);
    expect((await add('A2', 3)).status).toBe(201);
    expect((await add('A3', 3)).body.error.details).toEqual({ field: 'name' });
  });

  test('N6: a cleared field that has a default (null) means the default, on create and update', async () => {
    const path = '/api/admin/masters/seat-categories';
    const made = await as(ADMIN_A, request(app).post(path)).send({
      ...body('seat-categories'),
      sortOrder: null,
    });
    expect(made.status).toBe(201);
    expect(made.body.sortOrder).toBe(0);
    const saved = await as(ADMIN_A, request(app).put(`${path}/${made.body.id}`)).send({
      ...body('seat-categories'),
      sortOrder: null,
      rowVersion: made.body.rowVersion,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.sortOrder).toBe(0);
    // a switch can't be cleared: null is refused, not read as "on"
    const onOff = await as(ADMIN_A, request(app).put(`${path}/${made.body.id}`)).send({
      ...body('seat-categories'),
      showOnline: null,
      rowVersion: saved.body.rowVersion,
    });
    expect(onOff.body.error.details[0].path).toBe('body.showOnline');
  });

  test('areas: an inactive or unknown city → 400 on cityId; bad PIN → 400', async () => {
    for (const cityId of [2, 99]) {
      const res = await as(ADMIN_A, request(app).post('/api/admin/masters/areas')).send({
        ...body('areas'),
        cityId,
      });
      expect(res.body.error.details).toEqual([expect.objectContaining({ path: 'body.cityId' })]);
    }
    const pin = await as(ADMIN_A, request(app).post('/api/admin/masters/areas')).send({
      ...body('areas'),
      pincode: '012345',
    });
    expect(pin.body.error.details[0].path).toBe('body.pincode');
  });

  test('seat categories: colour normalised to #RRGGBB upper-case; invalid colour or sortOrder → 400', async () => {
    const res = await as(ADMIN_A, request(app).post('/api/admin/masters/seat-categories')).send(
      body('seat-categories'),
    );
    expect(res.body).toMatchObject({ colorHex: '#E10600', sortOrder: 2 });
    for (const patch of [
      { colorHex: '#E106' },
      { colorHex: 'e10600' },
      { sortOrder: -1 },
      { colorHex: undefined },
    ]) {
      const bad = await as(ADMIN_A, request(app).post('/api/admin/masters/seat-categories')).send({
        ...body('seat-categories', 5),
        ...patch,
      });
      expect(bad.status).toBe(400);
    }
  });

  describe('sales channels', () => {
    const BASE = '/api/admin/masters/sales-channels';
    let sys;
    beforeEach(async () => {
      db.__models.SalesChannel.rows.push({
        Id: 900,
        TenantId: 10,
        Code: 'WEB',
        Name: 'Website',
        ChannelType: 'ONLINE',
        IsSystem: true,
        AllowedModules: '["TICKETING","PARKING"]',
        IsActive: true,
        Description: null,
        RowVersion: Buffer.from([0, 0, 0, 0, 0, 0, 9, 0]),
        CreatedAtUtc: new Date(),
        UpdatedAtUtc: new Date(),
      });
      sys = (await as(ADMIN_A, request(app).get(`${BASE}/900`))).body;
    });

    test('system channel codes are reserved for new channels', async () => {
      const res = await as(ADMIN_A, request(app).post(BASE)).send({
        ...body('sales-channels'),
        code: 'BOXOFFICEPOS',
      });
      expect(res.body.error.details[0]).toMatchObject({ path: 'body.code', type: 'any.reserved' });
    });

    test('R28: an ordinary channel cannot be re-coded to a system code either', async () => {
      const own = (
        await as(ADMIN_A, request(app).post(BASE)).send({ ...body('sales-channels'), code: 'KIOSK1' })
      ).body;
      const res = await as(ADMIN_A, request(app).put(`${BASE}/${own.id}`)).send({
        ...body('sales-channels'),
        code: 'BOXOFFICEPOS',
        rowVersion: own.rowVersion,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.details[0]).toMatchObject({ path: 'body.code', type: 'any.reserved' });
    });

    test('an ordinary channel holding a code reserved by a later release can still be edited if the code stays', async () => {
      db.__models.SalesChannel.rows.push({
        Id: 901,
        TenantId: 10,
        Code: 'BOXOFFICEPOS',
        Name: 'Old POS',
        ChannelType: 'COUNTER',
        IsSystem: false,
        AllowedModules: '[]',
        IsActive: true,
        Description: null,
        RowVersion: Buffer.from([0, 0, 0, 0, 0, 0, 9, 1]),
        CreatedAtUtc: new Date(),
        UpdatedAtUtc: new Date(),
      });
      const row = (await as(ADMIN_A, request(app).get(`${BASE}/901`))).body;
      const res = await as(ADMIN_A, request(app).put(`${BASE}/901`)).send({
        ...body('sales-channels'),
        code: 'BOXOFFICEPOS',
        name: 'Counter POS',
        rowVersion: row.rowVersion,
      });
      expect(res.status).toBe(200);
    });

    test('D102: a channel sells active sales modules, stored by code; the type sets the client’s category', async () => {
      const add = (extra) =>
        as(ADMIN_A, request(app).post(BASE)).send({ ...body('sales-channels'), ...extra });
      const made = await add({ channelType: 'ONLINE', allowedModules: ['FNB', 'TICKETING'] });
      expect(made.body.allowedModules).toEqual(['FNB', 'TICKETING']);
      expect(db.__models.SalesChannel.rows.at(-1)).toMatchObject({
        AllowedModules: '["FNB","TICKETING"]',
        SalesChannelCategoryId: 2,
      });
      for (const code of ['PAYROLL', 'PARKING', 'NOPE']) {
        const bad = await add({ code: 'C2', name: 'Two', allowedModules: ['FNB', code] });
        expect(bad.status).toBe(400);
        expect(bad.body.error.details).toEqual([
          { path: 'body.allowedModules.1', message: 'is not an active sales module', type: 'ref.invalid' },
        ]);
      }
      expect((await add({ code: 'C2', name: 'Two', allowedModules: ['FNB', 'FNB'] })).status).toBe(400);
      expect((await add({ code: 'C-2', name: 'Two' })).status).toBe(400);
      expect((await add({ code: 'C2', name: 'Two' })).body.allowedModules).toEqual([]);
      for (const allowedModules of [undefined, null]) {
        const none = await add({ code: 'C3', name: 'Three', allowedModules });
        expect(none.body.error.details[0].path).toBe('body.allowedModules');
      }
    });

    test('D102: a system channel’s modules may change; a module retired since may stay', async () => {
      const res = await as(ADMIN_A, request(app).put(`${BASE}/900`)).send({
        name: 'Website',
        code: 'WEB',
        channelType: 'ONLINE',
        allowedModules: ['PARKING', 'FNB'],
        rowVersion: sys.rowVersion,
      });
      expect([res.status, res.body.allowedModules]).toEqual([200, ['PARKING', 'FNB']]);
    });

    test('a client cannot create a system channel (isSystem is read-only)', async () => {
      const res = await as(ADMIN_A, request(app).post(BASE)).send({
        ...body('sales-channels'),
        isSystem: true,
      });
      expect(res.body.isSystem).toBe(false);
    });

    test('system channels cannot be renamed, re-coded, re-typed or deactivated; description may change', async () => {
      const put = (patch) =>
        as(ADMIN_A, request(app).put(`${BASE}/900`)).send({
          name: 'Website',
          code: 'WEB',
          channelType: 'ONLINE',
          allowedModules: sys.allowedModules,
          rowVersion: sys.rowVersion,
          ...patch,
        });
      for (const patch of [{ name: 'Site' }, { code: 'SITE' }, { channelType: 'OFFLINE' }]) {
        const res = await put(patch);
        expect(res.status).toBe(400);
        expect(res.body.error.details[0].type).toBe('system.readOnly');
      }
      const off = await as(ADMIN_A, request(app).post(`${BASE}/900/deactivate`)).send({
        rowVersion: sys.rowVersion,
      });
      expect(off.status).toBe(409);
      expect(off.body.error.details).toEqual({ reason: 'SYSTEM_ROW' });
      const ok = await put({ description: 'Customer website' });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ description: 'Customer website', isSystem: true, isActive: true });
    });
  });

  describe('film territory states', () => {
    const BASE = '/api/admin/masters/film-territories';
    let ft;
    beforeEach(async () => {
      db.__models.FilmTerritory.rows.push({ Id: 7, Name: 'Mumbai', Code: 'MUM', IsActive: true });
      ft = { id: 7, ...(await as(ADMIN_A, request(app).get(`${BASE}/7/states`))).body };
      expect(ft.stateIds).toEqual([]);
    });

    test('PUT replaces the mapping, changes its rowVersion, audits; GET returns it', async () => {
      const put = await as(ADMIN_A, request(app).put(`${BASE}/${ft.id}/states`)).send({
        rowVersion: ft.rowVersion,
        stateIds: [2, 1],
      });
      expect(put.status).toBe(200);
      expect(put.body.stateIds).toEqual([1, 2]);
      expect(put.body.rowVersion).not.toBe(ft.rowVersion);
      const again = await as(ADMIN_A, request(app).put(`${BASE}/${ft.id}/states`)).send({
        rowVersion: put.body.rowVersion,
        stateIds: [2],
      });
      expect(again.body.stateIds).toEqual([2]);
      expect(db.__models.FilmTerritoryState.rows.map((r) => [r.TenantId, r.StateId])).toEqual([[10, 2]]);
      const got = await as(ADMIN_A, request(app).get(`${BASE}/${ft.id}/states`));
      expect(got.body).toEqual({ stateIds: [2], rowVersion: again.body.rowVersion });
      expect(audit).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          entity: 'FilmTerritoryState',
          before: { stateIds: [1, 2] },
          after: { stateIds: [2] },
        }),
      );
    });

    test('stale rowVersion → 409; unknown/inactive state → 400 per item; duplicates → 400', async () => {
      await as(ADMIN_A, request(app).put(`${BASE}/${ft.id}/states`)).send({
        rowVersion: ft.rowVersion,
        stateIds: [1],
      });
      const stale = await as(ADMIN_A, request(app).put(`${BASE}/${ft.id}/states`)).send({
        rowVersion: ft.rowVersion,
        stateIds: [2],
      });
      expect(stale.body.error.code).toBe('STALE_WRITE');
      const fresh = (await as(ADMIN_A, request(app).get(`${BASE}/${ft.id}/states`))).body;
      const bad = await as(ADMIN_A, request(app).put(`${BASE}/${ft.id}/states`)).send({
        rowVersion: fresh.rowVersion,
        stateIds: [1, 3, 99],
      });
      expect(bad.body.error.details.map((d) => d.path)).toEqual(['body.stateIds.1', 'body.stateIds.2']);
      const dup = await as(ADMIN_A, request(app).put(`${BASE}/${ft.id}/states`)).send({
        rowVersion: fresh.rowVersion,
        stateIds: [1, 1],
      });
      expect(dup.status).toBe(400);
      expect(db.__models.FilmTerritoryState.rows.map((r) => r.StateId)).toEqual([1]);
    });

    test('each company has its own mapping; unknown territory → 404; Masters:read users can GET but not PUT; no Masters → 403', async () => {
      const put = (p, stateIds) =>
        as(p, request(app).put(`${BASE}/${ft.id}/states`)).send({ rowVersion: ft.rowVersion, stateIds });
      expect((await put(ADMIN_A, [1])).status).toBe(200);
      // B still sees its own, empty, mapping, and saving it leaves A's alone.
      const b = await as(ADMIN_B, request(app).get(`${BASE}/${ft.id}/states`));
      expect(b.body.stateIds).toEqual([]);
      expect((await put(ADMIN_B, [2])).status).toBe(200);
      expect(db.__models.FilmTerritoryState.rows.map((r) => [r.TenantId, r.StateId])).toEqual([
        [10, 1],
        [20, 2],
      ]);
      expect((await as(ADMIN_A, request(app).get(`${BASE}/99/states`))).status).toBe(404);
      // A69: MGR_A holds Masters:read only.
      const read = await as(MGR_A, request(app).get(`${BASE}/${ft.id}/states`));
      expect(read.status).toBe(200);
      const denied = await as(MGR_A, request(app).put(`${BASE}/${ft.id}/states`)).send({
        rowVersion: read.body.rowVersion,
        stateIds: [1],
      });
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('FORBIDDEN');
      expect((await as(BOX_A, request(app).get(`${BASE}/${ft.id}/states`))).status).toBe(403);
      // D105: with Masters:edit but limited to some cinemas.
      const limited = await withPrincipal(
        MGR_A,
        { cinemaIds: [100], permissions: { Masters: ['read', 'edit'] } },
        () =>
          as(MGR_A, request(app).put(`${BASE}/${ft.id}/states`)).send({
            rowVersion: read.body.rowVersion,
            stateIds: [2],
          }),
      );
      expect(limited.status).toBe(403);
      expect(db.__models.FilmTerritoryState.rows).toHaveLength(2);
    });
  });
});

test('D105: staff limited to some cinemas cannot set or remove a seat category icon', async () => {
  const BASE = '/api/admin/masters/seat-categories';
  const cat = (await as(ADMIN_A, request(app).post(BASE)).send(body('seat-categories'))).body;
  const before = structuredClone(db.__models.SeatCategory.rows);
  const set = (id) =>
    as(MGR_A, request(app).put(`${BASE}/${id}/icon`))
      .set('If-Match', cat.rowVersion)
      .attach('file', Buffer.from('not looked at'), 'icon.png');
  const remove = (id) => as(MGR_A, request(app).delete(`${BASE}/${id}/icon`)).set('If-Match', cat.rowVersion);
  await withPrincipal(MGR_A, { cinemaIds: [100], permissions: { Masters: ['read', 'edit'] } }, async () => {
    expect([(await set(cat.id)).status, (await remove(cat.id)).status]).toEqual([403, 403]);
    expect([(await set(9999)).status, (await remove(9999)).status]).toEqual([404, 404]);
  });
  expect(db.__models.SeatCategory.rows).toEqual(before);
});

test('what a show is priced and sold by is readable with Schedules:read alone (D111)', async () => {
  const get = (key) => as(MGR_A, request(app).get(`/api/admin/masters/${key}`));
  await withPrincipal(MGR_A, { permissions: { Schedules: ['read'] } }, async () => {
    for (const key of ['seat-categories', 'sales-channels']) expect((await get(key)).status).toBe(200);
    expect((await get('areas')).status).toBe(403);
  });
});

test('seat categories are readable with Screens:read alone (seat map colours); nothing else is', async () => {
  // SITE_A holds Screens:read and no Masters permission.
  const list = (key) => as(SITE_A, request(app).get(`/api/admin/masters/${key}`));
  expect((await list('seat-categories')).status).toBe(200);
  expect((await list('areas')).status).toBe(403);
  const write = await as(SITE_A, request(app).post('/api/admin/masters/seat-categories')).send(
    body('seat-categories'),
  );
  expect(write.status).toBe(403);
});
