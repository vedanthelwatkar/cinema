'use strict';
// Reloads the staff principal on EVERY request (status, roles, permissions), inside the tenant
// transaction, so deactivation and permission changes apply immediately.
const { withTransaction, getSequelize, QueryTypes } = require('@cbp/db');
const system = require('@cbp/db/system');
const { UnauthenticatedError, ForbiddenError, CODES } = require('../errors');
const { PLATFORM_ADMIN_ROLE, TENANT_WIDE_ROLES, ACTIONS } = require('../constants');

// Runs on every request: bound parameters, so all users share one cached plan.
const select = (sql, bind) => getSequelize().query(sql, { bind, type: QueryTypes.SELECT });

/**
 * A6/A8: the token's version must be the user's current TokenVersion. Logout, refresh reuse,
 * email change, deactivation and password reset bump it, so every token minted before them is
 * refused at once. An integer comparison: no clocks on two hosts to agree.
 */
function staleToken(claims, tokenVersion) {
  return claims.tokenVersion !== tokenVersion;
}

function toPermissions(rows) {
  const perms = {};
  for (const r of rows) {
    if (!r.Module) continue;
    const set = perms[r.Module] || (perms[r.Module] = new Set());
    if (r.CanRead) set.add(ACTIONS.read);
    if (r.CanCreate) set.add(ACTIONS.create);
    if (r.CanEdit) set.add(ACTIONS.edit);
    if (r.CanDelete) set.add(ACTIONS.delete);
  }
  return Object.freeze(
    Object.fromEntries(
      Object.entries(perms)
        .filter(([, s]) => s.size)
        .map(([m, s]) => [m, Object.freeze([...s].sort())]),
    ),
  );
}

// TODO(Week 5, customer auth): the customer principal loader must compare the token's `ver`
// claim with Customer.TokenVersion on every request, as the staff loader does with User's (A6).
async function loadStaffPrincipal(claims) {
  if (claims.tenantId === null) {
    const u = await system.loadPlatformAdmin(claims.userId);
    if (!u || staleToken(claims, u.TokenVersion)) throw new UnauthenticatedError();
    if (u.Status !== 'ACTIVE') throw new ForbiddenError('Account is inactive.', CODES.ACCOUNT_INACTIVE);
    return Object.freeze({
      userId: u.Id,
      tenantId: null,
      email: u.Email,
      name: u.Name,
      isPlatformAdmin: true,
      roles: Object.freeze([PLATFORM_ADMIN_ROLE]),
      permissions: Object.freeze({}),
      cinemaIds: null,
    });
  }

  const ctx = { tenantId: claims.tenantId };
  return withTransaction(ctx, async () => {
    // A5.1/A43: one statement for user, tenant status, roles with permissions and cinemas
    // (roles and cinemas as JSON), instead of three round trips on every request.
    const [u] = await select(
      `SELECT u.Id, u.Email, u.Name, u.Status, u.TokenVersion, t.Status AS TenantStatus,
              (SELECT r.Name AS RoleName, r.IsSystem, p.Module, p.CanRead, p.CanCreate, p.CanEdit, p.CanDelete
                 FROM dbo.UserRole ur
                 JOIN dbo.Role r ON r.TenantId = ur.TenantId AND r.Id = ur.RoleId
                 LEFT JOIN dbo.RolePermission p ON p.TenantId = r.TenantId AND p.RoleId = r.Id
                WHERE ur.TenantId = u.TenantId AND ur.UserId = u.Id
                  FOR JSON PATH) AS RolesJson,
              (SELECT uc.CinemaId FROM dbo.UserCinema uc
                WHERE uc.TenantId = u.TenantId AND uc.UserId = u.Id
                ORDER BY uc.CinemaId
                  FOR JSON PATH) AS CinemasJson
         FROM dbo.[User] u JOIN dbo.Tenant t ON t.Id = u.TenantId
        WHERE u.TenantId = $tenantId AND u.Id = $userId AND u.IsPlatformAdmin = 0`,
      { tenantId: claims.tenantId, userId: claims.userId },
    );
    if (!u || staleToken(claims, u.TokenVersion)) throw new UnauthenticatedError();
    if (u.Status !== 'ACTIVE' || u.TenantStatus !== 'ACTIVE') {
      throw new ForbiddenError('Account is inactive.', CODES.ACCOUNT_INACTIVE);
    }
    const rows = u.RolesJson ? JSON.parse(u.RolesJson) : [];
    // Only the seeded system roles are tenant-wide: a custom role that copies the name can't
    // widen the scope (names are unique per tenant, so this can't collide anyway).
    // Permissions are the union of the user's roles, so one restricted role keeps the user
    // restricted: e.g. cinema_manager + report_viewer must not edit every cinema. tenant_admin
    // already holds every permission, so it widens nothing (D38).
    const roleRows = rows.filter((r, i, all) => all.findIndex((x) => x.RoleName === r.RoleName) === i);
    const wide = (r) => r.IsSystem && TENANT_WIDE_ROLES.includes(r.RoleName);
    const tenantWide =
      roleRows.some((r) => r.IsSystem && r.RoleName === 'tenant_admin') ||
      (roleRows.length > 0 && roleRows.every(wide));
    const cinemaIds = tenantWide
      ? null
      : Object.freeze((u.CinemasJson ? JSON.parse(u.CinemasJson) : []).map((c) => c.CinemaId));
    return Object.freeze({
      userId: u.Id,
      tenantId: claims.tenantId,
      cinemaIds,
      email: u.Email,
      name: u.Name,
      isPlatformAdmin: false,
      roles: Object.freeze([...new Set(rows.map((r) => r.RoleName))].sort()),
      permissions: toPermissions(rows),
    });
  });
}

module.exports = { loadStaffPrincipal, toPermissions, staleToken };
