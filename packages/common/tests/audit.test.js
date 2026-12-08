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
