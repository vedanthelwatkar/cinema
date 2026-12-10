'use strict';
// D13/F3: which context each pre-tenant write runs in, and that every write filters TenantId.
jest.mock('../src/context', () => ({
  withSystemContext: jest.fn((reason, fn) => fn()),
  withTransaction: jest.fn((ctx, fn) => fn()),
}));
jest.mock('../src/state', () => {
  const calls = [];
  const query = jest.fn(async (sql, { replacements }) => {
    calls.push({ sql, replacements });
    if (/^\s*UPDATE/.test(sql) && !/OUTPUT/.test(sql)) return [undefined, 1];
    if (/SELECT FamilyId, TenantId/.test(sql)) return [{ FamilyId: 'fam', TenantId: 10 }];
    return [{ id: 7, userId: 1, tenantId: 10, locked: 0 }];
  });
  return { sequelize: () => ({ query }), logger: () => ({ info() {} }), __calls: calls };
});

const context = require('../src/context');
const state = require('../src/state');
const system = require('../src/system');

const writes = () => state.__calls.filter((c) => /^\s*(UPDATE|INSERT)/.test(c.sql));

beforeEach(() => {
  jest.clearAllMocks();
  state.__calls.length = 0;
});

const tenantWrites = [
  [
    'completeLogin',
    () =>
      system.completeLogin({
        userId: 1,
        tenantId: 10,
        passwordHashRead: 'h',
        tokenHash: 't',
        familyId: 'f',
        ttlSeconds: 60,
      }),
  ],
  ['beginLoginAttempt', () => system.beginLoginAttempt({ userId: 1, tenantId: 10 })],
  ['clearLoginFailures', () => system.clearLoginFailures({ userId: 1, tenantId: 10 })],
  [
    'rotateRefreshToken',
    () =>
      system.rotateRefreshToken({
        oldId: 1,
        tenantId: 10,
        userId: 1,
        familyId: 'f',
        newTokenHash: 'n',
        ttlSeconds: 60,
      }),
  ],
  ['revokeRefreshFamily', () => system.revokeRefreshFamily({ familyId: 'f', tenantId: 10 })],
  [
    'consumePasswordReset',
    () => system.consumePasswordReset({ tokenHash: 't', tenantId: 10, newPasswordHash: 'h' }),
  ],
  [
    'createPasswordReset',
    () =>
      system.createPasswordReset({
        userId: 1,
        tenantId: 10,
        tokenHash: 't',
        ttlMinutes: 30,
        to: 'a@b.c',
        payloadJson: '{}',
      }),
  ],
  ['recordAuthAudit', () => system.recordAuthAudit({ tenantId: 10, userId: 1, action: 'X' })],
];

test.each(tenantWrites)(
  '%s for a tenant user runs in that tenant’s RLS transaction, never Bypass',
  async (_, call) => {
    await call();
    expect(context.withTransaction).toHaveBeenCalledWith({ tenantId: 10 }, expect.any(Function));
    expect(context.withSystemContext).not.toHaveBeenCalled();
    for (const w of writes()) {
      expect(w.replacements.tenantId).toBe(10);
      if (!/^\s*INSERT INTO dbo\.(RefreshToken|EmailOutbox|AuditLog)/.test(w.sql))
        expect(w.sql).toMatch(/TenantId = :tenantId/);
    }
  },
);

test('platform rows (TenantId NULL) are written under Bypass with a NULL-safe tenant filter', async () => {
  await system.completeLogin({
    userId: 3,
    tenantId: null,
    passwordHashRead: 'h',
    tokenHash: 't',
    familyId: 'f',
    ttlSeconds: 60,
  });
  expect(context.withSystemContext).toHaveBeenCalledWith('auth:login-success', expect.any(Function));
  expect(context.withTransaction).not.toHaveBeenCalled();
  const userUpdate = writes().find((w) => /UPDATE dbo\.\[User\]/.test(w.sql));
  expect(userUpdate.sql).toMatch(/TenantId IS NULL AND :tenantId IS NULL/);
  expect(userUpdate.replacements.tenantId).toBeNull();
});

test('unknown-account audit (no tenant) goes through Bypass', async () => {
  await system.recordAuthAudit({ action: 'LOGIN_FAILED' });
  expect(context.withSystemContext).toHaveBeenCalledWith('auth:audit', expect.any(Function));
});

test('logout looks the token up under Bypass, then revokes in the token’s tenant transaction', async () => {
  await system.revokeRefreshToken('hash', 'LOGOUT');
  expect(context.withSystemContext).toHaveBeenCalledWith('auth:refresh-revoke-lookup', expect.any(Function));
  expect(context.withTransaction).toHaveBeenCalledWith({ tenantId: 10 }, expect.any(Function));
  expect(writes()[0].replacements).toMatchObject({ familyId: 'fam', tenantId: 10, reason: 'LOGOUT' });
});
