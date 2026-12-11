'use strict';
// A61: the fake database enforces what the real tenant guard enforces, so a service that forgets
// withTenant, a transaction or a raw-SQL handler fails here instead of passing by accident.
const { createFakeDb } = require('./fakeDb');

const db = createFakeDb({ Brand: {}, Currency: {}, Widget: {} }, { allowViolations: true });
const M = db.__models;
const ctx = { tenantId: 10 };
const other = { tenantId: 20 };
const guardError = (msg) =>
  expect.objectContaining({ name: 'TenantGuardError', message: expect.stringMatching(msg) });

beforeEach(() => {
  M.Brand.rows.splice(
    0,
    M.Brand.rows.length,
    { Id: 1, TenantId: 10, Name: 'A' },
    { Id: 2, TenantId: 20, Name: 'B' },
  );
  db.__setSql(null);
  db.__violations.length = 0;
});

test('a tenant model call outside a transaction throws', async () => {
  await expect(M.Brand.findOne({ where: { TenantId: 10, Id: 1 } })).rejects.toEqual(
    guardError(/outside withTransaction/),
  );
  expect(db.__violations).toHaveLength(1);
});

test('where must carry the transaction tenant', async () => {
  await db.withTransaction(ctx, async () => {
    await expect(M.Brand.findOne({ where: { Id: 1 } })).rejects.toEqual(guardError(/lacks TenantId/));
    await expect(M.Brand.findAll({ where: { TenantId: 20 } })).rejects.toEqual(guardError(/does not match/));
    await expect(M.Brand.destroy({ where: { Id: 2 } })).rejects.toEqual(guardError(/lacks TenantId/));
    await expect(M.Brand.findOne({ where: { TenantId: 10, Id: 1 } })).resolves.toMatchObject({ Name: 'A' });
  });
});

test('create needs the transaction tenant and update may not move a row to another tenant', async () => {
  await db.withTransaction(ctx, async () => {
    await expect(M.Brand.create({ TenantId: 20, Name: 'X' })).rejects.toEqual(guardError(/does not match/));
    await expect(M.Brand.bulkCreate([{ Name: 'Y' }])).rejects.toEqual(guardError(/does not match/));
    await expect(M.Brand.update({ TenantId: 20 }, { where: { TenantId: 10, Id: 1 } })).rejects.toEqual(
      guardError(/cannot be changed/),
    );
  });
  expect(M.Brand.rows.find((r) => r.Id === 1).TenantId).toBe(10);
});

test('fake-only models default to tenant-owned; real global masters are unguarded', async () => {
  await expect(M.Widget.findAll({ where: {} })).rejects.toEqual(guardError(/outside withTransaction/));
  await expect(M.Currency.findAll({ where: {} })).resolves.toEqual([]);
});

test('skipTenantCheck needs a reason and the system context', async () => {
  await db.withTransaction(ctx, async () => {
    await expect(M.Brand.findAll({ where: {}, skipTenantCheck: 'job' })).rejects.toEqual(
      guardError(/outside withSystemContext/),
    );
  });
  await db.withSystemContext('test', async () => {
    await expect(M.Brand.findAll({ where: {}, skipTenantCheck: ' ' })).rejects.toEqual(
      guardError(/needs a reason/),
    );
    await expect(M.Brand.findAll({ where: {}, skipTenantCheck: 'job' })).resolves.toHaveLength(2);
  });
});

test('a nested transaction for another tenant throws', async () => {
  await expect(db.withTransaction(ctx, () => db.withTransaction(other, async () => 1))).rejects.toEqual(
    guardError(/nested withTransaction/),
  );
  await expect(db.withTransaction(ctx, () => db.withTransaction(ctx, async () => 1))).resolves.toBe(1);
});

test('raw SQL with no handler, outside a transaction or for another tenant throws', async () => {
  const q = db.getSequelize().query;
  await expect(db.withTransaction(ctx, () => q('SELECT 1', {}))).rejects.toEqual(
    guardError(/no __setSql handler/),
  );
  db.__setSql(() => [{ n: 1 }]);
  await expect(q('SELECT 1', {})).rejects.toEqual(guardError(/outside withTransaction/));
  await expect(
    db.withTransaction(ctx, () =>
      q('SELECT 1 WHERE TenantId = :tenantId', { replacements: { tenantId: 20 } }),
    ),
  ).rejects.toEqual(guardError(/does not match/));
  await expect(
    db.withTransaction(ctx, () =>
      q('SELECT 1 WHERE TenantId = :tenantId', { replacements: { tenantId: 10 } }),
    ),
  ).resolves.toEqual([{ n: 1 }]);
});

test('a throw inside the transaction rolls every table back', async () => {
  await expect(
    db.withTransaction(ctx, async () => {
      await M.Brand.create({ TenantId: 10, Name: 'C' });
      throw new Error('boom');
    }),
  ).rejects.toThrow('boom');
  expect(M.Brand.rows.map((r) => r.Name)).toEqual(['A', 'B']);
});
