'use strict';
// A platform admin's password and account, changed from the server's command line only
// (scripts/manage-platform-admin.js, D128). No route leads here.
const { withSystemContext, getModels, literal, LOCK } = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { USER_STATUS } = require('@cbp/common/constants');
const { newPasswordValues } = require('./passwords');

const ACTIONS = Object.freeze({ password: 'password', deactivate: 'deactivate' });

/** @param {{ email: string, action: 'password'|'deactivate', hash: string|null }} input hash: of the new password */
function managePlatformAdmin({ email, action, hash }) {
  return withSystemContext('platform:manage-admin-script', async () => {
    const { User, RefreshToken } = getModels();
    // All of them, locked: two people deactivating each other at once can't leave none.
    const admins = await User.findAll({
      where: { TenantId: null, IsPlatformAdmin: true },
      attributes: ['Id', 'Email', 'Status'],
      ...LOCK.UPDATE,
    });
    const user = admins.find((u) => u.Email.toLowerCase() === email);
    if (!user) throw new Error('There is no platform admin with this email.');
    const others = admins.filter((u) => u.Id !== user.Id && u.Status === USER_STATUS.ACTIVE);
    if (action === ACTIONS.deactivate && !others.length)
      throw new Error('This is the only active platform admin. Create another one first.');
    const values =
      action === ACTIONS.password
        ? { ...newPasswordValues(hash), Status: USER_STATUS.ACTIVE }
        : { Status: USER_STATUS.INACTIVE, TokenVersion: literal('TokenVersion + 1') };
    await User.update(
      { ...values, EditVersion: literal('EditVersion + 1') },
      { where: { TenantId: null, Id: user.Id } },
    );
    await RefreshToken.update(
      { RevokedAtUtc: new Date(), RevokedReason: 'ADMIN' },
      { where: { TenantId: null, UserId: user.Id, RevokedAtUtc: null } },
    );
    await audit(
      { tenantId: null, userId: null, requestId: 'cli' },
      {
        action: action === ACTIONS.password ? 'PLATFORM_ADMIN_PASSWORD_SET' : 'PLATFORM_ADMIN_DEACTIVATED',
        entity: 'User',
        entityId: user.Id,
        before: { status: user.Status },
        after: { status: values.Status },
      },
    );
  });
}

module.exports = { ACTIONS, managePlatformAdmin };
