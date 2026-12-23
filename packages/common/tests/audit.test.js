'use strict';
// audit() writes inside the caller's transaction, redacts secrets and bounds every column.
const mockCreate = jest.fn(async () => {});
let mockTx = null;
jest.mock('@cbp/db', () => ({
  getModels: () => ({ AuditLog: { create: mockCreate } }),
  currentTransaction: () => mockTx,
}));
const { audit } = require('../src/audit');

beforeEach(() => {
  mockCreate.mockClear();
  mockTx = { id: 'mockTx' };
});

test('refuses to run outside a transaction or without action/entity', async () => {
  mockTx = null;
  await expect(audit({}, { action: 'a', entity: 'e' })).rejects.toThrow(/inside the caller/);
  mockTx = { id: 'mockTx' };
  await expect(audit({}, { entity: 'e' })).rejects.toThrow(/required/);
});

test('writes one row in the caller transaction with redacted, bounded values', async () => {
  const ctx = { tenantId: 7, userId: 3, ip: '10.0.0.1', requestId: 'req_1' };
  await audit(ctx, {
    action: 'user.update',
    entity: 'User',
    entityId: 42,
    before: { Email: 'a@x.test', PasswordHash: 'secret-hash' },
    after: { Email: 'b@x.test' },
  });
  const [row, opts] = mockCreate.mock.calls[0];
  expect(opts).toEqual({ transaction: mockTx });
  expect(row).toMatchObject({
    TenantId: 7,
    UserId: 3,
    Action: 'user.update',
    Entity: 'User',
    EntityId: '42',
  });
  expect(row.BeforeJson).not.toContain('secret-hash');
  expect(JSON.parse(row.AfterJson)).toEqual({ Email: 'b@x.test' });
  expect(row.AtUtc).toBeInstanceOf(Date);
});

test('platform actions have no tenant; oversized JSON is truncated; long strings are cut', async () => {
  await audit(
    { isPlatformAdmin: true, ip: 'x'.repeat(100) },
    { action: 'a'.repeat(80), entity: 'E', before: { s: 'y'.repeat(200000) } },
  );
  const [row] = mockCreate.mock.calls[0];
  expect(row).toMatchObject({
    TenantId: null,
    UserId: null,
    EntityId: null,
    AfterJson: null,
    RequestId: null,
  });
  expect(row.Action).toHaveLength(50);
  expect(row.Ip).toHaveLength(45);
  expect(JSON.parse(row.BeforeJson)).toEqual({ truncated: true });
  await audit(null, { action: 'a', entity: 'E' });
  expect(mockCreate.mock.calls[1][0]).toMatchObject({ TenantId: null, Ip: null });
});

test('A57: arrays over 100 entries keep the first 100 and the total; dates, buffers and short arrays are untouched', async () => {
  const seats = Array.from({ length: 1000 }, (_, i) => `A${i + 1}`);
  const at = new Date('2026-12-10T00:00:00Z');
  await audit(
    { tenantId: 1 },
    { action: 'a', entity: 'E', after: { seats, few: [1, 2], at, nested: { seats } } },
  );
  const after = JSON.parse(mockCreate.mock.calls[0][0].AfterJson);
  expect(after.seats.total).toBe(1000);
  expect(after.seats.first).toHaveLength(100);
  expect(after.seats.first[99]).toBe('A100');
  expect(after.nested.seats.total).toBe(1000);
  expect(after.few).toEqual([1, 2]);
  expect(after.at).toBe('2026-12-10T00:00:00.000Z');
});

test('N10: a long list on both sides keeps every row that changed, old and new', async () => {
  const rows = (minutes) => Array.from({ length: 150 }, (_, i) => ({ cinemaId: i + 1, minutes: minutes(i) }));
  await audit(
    { tenantId: 1 },
    {
      action: 'a',
      entity: 'E',
      before: { items: rows(() => 15) },
      after: { items: rows((i) => (i >= 120 ? 20 : 15)) },
    },
  );
  const { BeforeJson, AfterJson } = mockCreate.mock.calls[0][0];
  const [before, after] = [JSON.parse(BeforeJson).items, JSON.parse(AfterJson).items];
  expect(before.total).toBe(150);
  expect(before.changed).toHaveLength(30);
  expect(before.changed[29]).toEqual({ cinemaId: 150, minutes: 15 });
  expect(after.changed[29]).toEqual({ cinemaId: 150, minutes: 20 });

  // everything changed: all 150 old rows are kept, not the first 100
  await audit({ tenantId: 1 }, { action: 'a', entity: 'E', before: rows(() => 15), after: rows(() => 20) });
  expect(JSON.parse(mockCreate.mock.calls[1][0].BeforeJson).changed).toHaveLength(150);
});

test('N10: lists of up to 100 rows stay whole; secrets inside changed rows are still redacted', async () => {
  await audit({ tenantId: 1 }, { action: 'a', entity: 'E', before: [1, 2], after: [2] });
  expect(JSON.parse(mockCreate.mock.calls[0][0].BeforeJson)).toEqual([1, 2]);
  const many = Array.from({ length: 101 }, (_, i) => ({ i, token: `t${i}` }));
  await audit({ tenantId: 1 }, { action: 'a', entity: 'E', before: many, after: [] });
  const saved = mockCreate.mock.calls[1][0].BeforeJson;
  expect(JSON.parse(saved).changed).toHaveLength(101);
  expect(saved).not.toContain('"t5"');
});
