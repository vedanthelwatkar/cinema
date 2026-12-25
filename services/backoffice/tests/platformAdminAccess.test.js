'use strict';
const mockUser = { findAll: jest.fn(), update: jest.fn() };
const mockToken = { update: jest.fn() };
jest.mock('@cbp/db', () => ({
  withSystemContext: jest.fn((reason, fn) => fn()),
  getModels: () => ({ User: mockUser, RefreshToken: mockToken }),
  literal: (sql) => sql,
  LOCK: { UPDATE: { tableHint: 'UPDLOCK' } },
}));
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn() }));
const { audit } = require('@cbp/common/audit');
const { ACTIONS, managePlatformAdmin } = require('../src/services/platformAdminAccess');

const admin = (Id, Status = 'ACTIVE') => ({ Id, Email: `a${Id}@example.test`, Status });
const deactivate = () =>
  managePlatformAdmin({ email: 'a1@example.test', action: ACTIONS.deactivate, hash: null });
beforeEach(() => jest.clearAllMocks());

test('the last active platform admin stays', async () => {
  mockUser.findAll.mockResolvedValue([admin(1), admin(2, 'INACTIVE')]);
  await expect(deactivate()).rejects.toThrow('only active platform admin');
  expect(mockUser.update).not.toHaveBeenCalled();
});

test('deactivating and a new password both end the sessions and are audited', async () => {
  mockUser.findAll.mockResolvedValue([admin(1), admin(2)]);
  await deactivate();
  await managePlatformAdmin({ email: 'a1@example.test', action: ACTIONS.password, hash: 'H' });
  expect(mockUser.update.mock.calls.map(([v]) => v)).toEqual([
    { Status: 'INACTIVE', TokenVersion: 'TokenVersion + 1', EditVersion: 'EditVersion + 1' },
    expect.objectContaining({ PasswordHash: 'H', Status: 'ACTIVE', EditVersion: 'EditVersion + 1' }),
  ]);
  expect(mockToken.update).toHaveBeenCalledTimes(2);
  expect(mockUser.findAll.mock.calls[0][0].tableHint).toBe('UPDLOCK');
  expect(audit.mock.calls.map(([, a]) => [a.action, a.before.status, a.after.status])).toEqual([
    ['PLATFORM_ADMIN_DEACTIVATED', 'ACTIVE', 'INACTIVE'],
    ['PLATFORM_ADMIN_PASSWORD_SET', 'ACTIVE', 'ACTIVE'],
  ]);
});
