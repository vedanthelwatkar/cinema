'use strict';
// F1 locking pattern, call order against the fake DB (docs/database.md → Querying rules).
// The two-connection race against SQL Server is masters.locking.int.test.js.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb(
    {
      Parent: {},
      Child: {},
      Planet: {},
      Brand: {},
      Cinema: {},
      Company: {},
      CompanyGst: {},
    },
    { global: ['Planet'] },
  ),
);
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const db = require('@cbp/db');
const { defineMaster } = require('../src/masters/defineMaster');
const { createMasterService } = require('../src/masters/createMasterService');
const { brandLocks, companyLocks } = require('../src/masters/companyMasters');
const f = require('../src/masters/fields');

const ctx = { tenantId: 10, userId: 1, cinemaIds: null };
const M = db.__models;
const lockedChecks = jest.fn(async () => {});

const parent = createMasterService(
  defineMaster({
    key: 'parents',
    model: 'Parent',
    entity: 'Parent',
    plural: 'Parents',
    defaultSort: 'name',
    fields: { name: { column: 'Name', schema: f.name(50), required: true, sort: true } },
    usedBy: [{ model: 'Child', column: 'ParentId', label: 'child' }],
    lockedChecks,
  }),
);
const child = createMasterService(
  defineMaster({
    key: 'children',
    model: 'Child',
    entity: 'Child',
    plural: 'Children',
    defaultSort: 'name',
    fields: {
      name: { column: 'Name', schema: f.name(50), required: true, sort: true },
      parentId: { column: 'ParentId', schema: f.id(), ref: { model: 'Parent', scope: 'tenant' } },
      planetId: { column: 'PlanetId', schema: f.id(), ref: { model: 'Planet', scope: 'global' } },
    },
  }),
);

const rv = (row) => Buffer.from(row.RowVersion).toString('base64');
const ops = () => db.__log.map((l) => `${l.model}.${l.op}${l.hint ? `:${l.hint}` : ''}`);

beforeEach(() => {
  for (const m of Object.values(M)) m.rows.length = 0;
  db.__log.length = 0;
  lockedChecks.mockClear();
  M.Parent.rows.push({
    Id: 1,
    TenantId: 10,
    Name: 'P',
    IsActive: true,
    RowVersion: Buffer.alloc(8, 1),
    CreatedAtUtc: new Date(),
    UpdatedAtUtc: new Date(),
  });
  M.Planet.rows.push({ Id: 7, Name: 'Earth', IsActive: true });
});

test('child write reads its tenant parent with HOLDLOCK; global refs stay unlocked', async () => {
  await child.create(ctx, { name: 'C', parentId: 1, planetId: 7 });
  expect(ops()).toEqual(expect.arrayContaining(['Parent.findOne:HOLDLOCK', 'Planet.findOne']));
  expect(ops().indexOf('Parent.findOne:HOLDLOCK')).toBeLessThan(ops().indexOf('Child.create'));
});

test('deactivate: CAS UPDATE first, then READCOMMITTEDLOCK child check, then lockedChecks', async () => {
  await parent.setActive(ctx, 1, { rowVersion: rv(M.Parent.rows[0]) }, false);
  const o = ops();
  const upd = o.indexOf('Parent.update');
  expect(upd).toBeGreaterThan(-1);
  expect(o.indexOf('Child.findOne:READCOMMITTEDLOCK')).toBeGreaterThan(upd);
  expect(lockedChecks).toHaveBeenCalledWith(ctx, {}, expect.objectContaining({ op: 'deactivate' }));
  expect(M.Parent.rows[0].IsActive).toBe(false);
});

test('deactivate with an active child → 409 IN_USE and the CAS rolls back', async () => {
  M.Child.rows.push({ Id: 5, TenantId: 10, Name: 'C', ParentId: 1, IsActive: true });
  const before = rv(M.Parent.rows[0]);
  await expect(parent.setActive(ctx, 1, { rowVersion: before }, false)).rejects.toMatchObject({
    status: 409,
    details: { reason: 'IN_USE', usedBy: 'child' },
  });
  expect(M.Parent.rows[0].IsActive).toBe(true);
  expect(rv(M.Parent.rows[0])).toBe(before);
});

test('update runs lockedChecks after the CAS', async () => {
  await parent.update(ctx, 1, { name: 'Q', rowVersion: rv(M.Parent.rows[0]) });
  expect(lockedChecks).toHaveBeenCalledWith(
    ctx,
    expect.objectContaining({ name: 'Q' }),
    expect.objectContaining({ op: 'update' }),
  );
  expect(ops().indexOf('Parent.update')).toBeGreaterThan(-1);
});

test('a lockedChecks refusal rolls the update back', async () => {
  lockedChecks.mockRejectedValueOnce(new Error('locked'));
  await expect(parent.update(ctx, 1, { name: 'Q', rowVersion: rv(M.Parent.rows[0]) })).rejects.toThrow(
    'locked',
  );
  expect(M.Parent.rows[0].Name).toBe('P');
});

test('brand → company lock and the PAN lock read children with READCOMMITTEDLOCK', async () => {
  M.Cinema.rows.push({ Id: 3, TenantId: 10, BrandId: 2, CompanyId: 1, GstinOverride: null });
  await expect(
    db.withTransaction(ctx, () =>
      brandLocks(ctx, { companyId: 9 }, { op: 'update', existing: { Id: 2, CompanyId: 1 } }),
    ),
  ).rejects.toMatchObject({ status: 400 });
  expect(ops()).toEqual(['Cinema.findOne:READCOMMITTEDLOCK']);
  db.__log.length = 0;
  await expect(
    db.withTransaction(ctx, () =>
      companyLocks(ctx, { pan: 'BBBBB2222B' }, { op: 'update', existing: { Id: 1, Pan: 'AAAAA1111A' } }),
    ),
  ).resolves.toBeUndefined();
  expect(ops()).toEqual(['CompanyGst.findOne:READCOMMITTEDLOCK', 'Cinema.findOne:READCOMMITTEDLOCK']);
});

test('reactivation re-checks current tenant refs with HOLDLOCK; global refs are not re-checked', async () => {
  M.Parent.rows[0].IsActive = false;
  M.Planet.rows[0].IsActive = false;
  M.Child.rows.push({
    Id: 5,
    TenantId: 10,
    Name: 'C',
    ParentId: 1,
    PlanetId: 7,
    IsActive: false,
    RowVersion: Buffer.alloc(8, 2),
    CreatedAtUtc: new Date(),
    UpdatedAtUtc: new Date(),
  });
  await expect(child.setActive(ctx, 5, { rowVersion: rv(M.Child.rows[0]) }, true)).rejects.toMatchObject({
    status: 409,
    details: { reason: 'REF_INACTIVE', field: 'parentId' },
  });
  expect(ops()).toContain('Parent.findOne:HOLDLOCK');
  expect(ops()).not.toContain('Planet.findOne');
  M.Parent.rows[0].IsActive = true;
  await expect(child.setActive(ctx, 5, { rowVersion: rv(M.Child.rows[0]) }, true)).resolves.toMatchObject({
    isActive: true,
  });
});
