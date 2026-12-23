'use strict';
const tenantWide = require('./tenantWide');
// Roles (docs/backoffice.md → Tenant & users; tenancy-and-security.md → Authorization). Module
// Roles. System roles (seeded per tenant) are read-only; custom roles carry a module × action
// grid in RolePermission. Rules (D41):
//   - the caller must hold every permission of the role before AND after the change (nobody
//     grants beyond themselves, nor edits a role stronger than themselves);
//   - nobody edits or deletes a role they hold (that would change their own permissions);
//   - delete only when no user holds it: CAS the role first (X lock; assignments read roles
//     with LOCK.HOLD, so they wait), then look for holders with LOCK.COMMITTED (D40).
// Permissions are returned as { Module: ['create', 'delete', 'edit', 'read'] } (same shape as /auth/me).
const { withTransaction, withTenant, getModels, Op, LOCK, UniqueConstraintError } = require('@cbp/db');
const { staleWrite, NotFoundError, ForbiddenError, ConflictError, CODES } = require('@cbp/common/errors');
const { escapeLike } = require('@cbp/common/pagination');
const { audit } = require('@cbp/common/audit');
const { toFindOptions, pageResult } = require('@cbp/common/pagination');
const { ACTIONS } = require('@cbp/common/constants');
const { rowVersionOf, rowVersionB64 } = require('../masters/createMasterService');

const ROLE_ATTRS = ['Id', 'Name', 'IsSystem', 'RowVersion', 'CreatedAtUtc', 'UpdatedAtUtc'];
const PERM_ATTRS = ['RoleId', 'Module', 'CanRead', 'CanCreate', 'CanEdit', 'CanDelete'];
const { ROLE_SORT: SORT } = require('../validators/users.validators');

function permsFromRows(rows) {
  const out = {};
  for (const p of rows) {
    const actions = [
      p.CanCreate && ACTIONS.create,
      p.CanDelete && ACTIONS.delete,
      p.CanEdit && ACTIONS.edit,
      p.CanRead && ACTIONS.read,
    ].filter(Boolean);
    if (actions.length) out[p.Module] = actions;
  }
  return out;
}

function toDto(role, permissions) {
  const r = typeof role.get === 'function' ? role.get({ plain: true }) : role;
  return {
    id: r.Id,
    name: r.Name,
    isSystem: Boolean(r.IsSystem),
    permissions,
    rowVersion: rowVersionB64(r),
    createdAtUtc: new Date(r.CreatedAtUtc).toISOString(),
    updatedAtUtc: new Date(r.UpdatedAtUtc).toISOString(),
  };
}

/** Every (module, action) of `perms` that the caller lacks. */
function beyondCaller(ctx, perms) {
  const held = ctx.permissions || {};
  const missing = [];
  for (const [module, actions] of Object.entries(perms))
    for (const a of actions) if (!(held[module] || []).includes(a)) missing.push(`${module}:${a}`);
  return missing;
}

function createRolesService() {
  const m = () => getModels();

  async function permsOf(ctx, roleIds) {
    const byRole = new Map(roleIds.map((id) => [id, []]));
    if (!roleIds.length) return new Map();
    const rows = await m().RolePermission.findAll({
      where: withTenant(ctx, { RoleId: { [Op.in]: roleIds } }),
      attributes: PERM_ATTRS,
    });
    for (const r of rows) byRole.get(r.RoleId).push(r);
    return new Map([...byRole].map(([id, list]) => [id, permsFromRows(list)]));
  }

  async function findRole(ctx, id, lock = {}) {
    const row = await m().Role.findOne({
      where: withTenant(ctx, { Id: id }),
      attributes: ROLE_ATTRS,
      ...lock,
    });
    if (!row) throw new NotFoundError();
    return row;
  }

  async function detail(ctx, id) {
    const row = await findRole(ctx, id);
    return toDto(row, (await permsOf(ctx, [id])).get(id));
  }

  async function list(ctx, query) {
    return withTransaction(ctx, async () => {
      const where = {};
      if (query.isSystem !== undefined) where.IsSystem = query.isSystem;
      if (query.q) where.Name = { [Op.like]: `%${escapeLike(query.q)}%` };
      const { rows, count } = await m().Role.findAndCountAll({
        where: withTenant(ctx, where),
        attributes: ROLE_ATTRS,
        ...toFindOptions(query, SORT),
      });
      const perms = await permsOf(
        ctx,
        rows.map((r) => r.Id),
      );
      return pageResult(
        rows.map((r) => toDto(r, perms.get(r.Id))),
        count,
        query,
      );
    });
  }

  const get = (ctx, id) => withTransaction(ctx, () => detail(ctx, id));

  /** Roles are shared by every cinema of the tenant: a cinema-restricted user can't change them. */
  const assertTenantWide = (ctx) => tenantWide.assertTenantWide(ctx, 'Roles apply to every cinema');

  function assertWithinCaller(ctx, perms) {
    const missing = beyondCaller(ctx, perms);
    if (missing.length)
      throw new ForbiddenError(`You can't grant permissions you don't hold: ${missing.join(', ')}.`);
  }

  /** Writable custom role: not system, not held by the caller. */
  async function writable(ctx, id, rowVersion) {
    const row = await findRole(ctx, id);
    const r = row.get({ plain: true });
    if (r.IsSystem) throw new ForbiddenError('System roles are read-only.');
    const mine = await m().UserRole.findOne({
      where: withTenant(ctx, { UserId: ctx.userId, RoleId: id }),
      attributes: ['Id'],
    });
    if (mine) throw new ForbiddenError("You can't change a role you hold.");
    if (!Buffer.from(rowVersion, 'base64').equals(rowVersionOf(r))) throw staleWrite();
    return r;
  }

  /** Compare-and-set; returns the new { RowVersion, UpdatedAtUtc } (OUTPUT INSERTED, A54). */
  async function casRole(ctx, id, rowVersion, values) {
    const [n, rows] = await m().Role.update(
      { ...values, UpdatedBy: ctx.userId },
      {
        where: withTenant(ctx, { Id: id, IsSystem: false, RowVersion: Buffer.from(rowVersion, 'base64') }),
        fields: [...Object.keys(values), 'UpdatedBy', 'UpdatedAtUtc'],
        returning: ['RowVersion', 'UpdatedAtUtc'],
      },
    );
    if (n !== 1) throw staleWrite();
    const out = typeof rows[0].get === 'function' ? rows[0].get({ plain: true }) : rows[0];
    return { RowVersion: out.RowVersion, UpdatedAtUtc: out.UpdatedAtUtc };
  }

  async function writePerms(ctx, roleId, perms) {
    const rows = Object.entries(perms)
      .filter(([, actions]) => actions.length)
      .map(([Module, actions]) => ({
        TenantId: ctx.tenantId,
        RoleId: roleId,
        Module,
        CanRead: actions.includes(ACTIONS.read),
        CanCreate: actions.includes(ACTIONS.create),
        CanEdit: actions.includes(ACTIONS.edit),
        CanDelete: actions.includes(ACTIONS.delete),
      }));
    if (rows.length) await m().RolePermission.bulkCreate(rows);
    return permsFromRows(rows); // what a re-read would return (A54: no re-read)
  }

  const duplicate = () =>
    new ConflictError(CODES.DUPLICATE, 'This name is already in use.', { field: 'name' });

  async function create(ctx, input) {
    assertTenantWide(ctx);
    assertWithinCaller(ctx, input.permissions);
    try {
      return await withTransaction(ctx, async () => {
        const values = {
          TenantId: ctx.tenantId,
          Name: input.name,
          IsSystem: false,
          CreatedBy: ctx.userId,
          UpdatedBy: ctx.userId,
        };
        const role = await m().Role.create(values, { fields: Object.keys(values) });
        await writePerms(ctx, role.Id, input.permissions);
        const dto = await detail(ctx, role.Id);
        await audit(ctx, { action: 'ROLE_CREATED', entity: 'Role', entityId: role.Id, after: dto });
        return dto;
      });
    } catch (err) {
      if (err instanceof UniqueConstraintError) throw duplicate();
      throw err;
    }
  }

  async function update(ctx, id, input) {
    assertTenantWide(ctx);
    assertWithinCaller(ctx, input.permissions);
    try {
      return await withTransaction(ctx, async () => {
        const role = await writable(ctx, id, input.rowVersion);
        // A54/R20: the role is already loaded; only its permissions are read.
        const before = toDto(role, (await permsOf(ctx, [id])).get(id));
        assertWithinCaller(ctx, before.permissions);
        const out = await casRole(ctx, id, input.rowVersion, { Name: input.name });
        // A31: after the CAS (X lock on the role), with a locking read: an assignment of this
        // role to the caller that committed meanwhile is seen here, and a later one waits on
        // our lock (it reads the role with HOLD) and then sees the new permissions.
        const mine = await m().UserRole.findOne({
          where: withTenant(ctx, { UserId: ctx.userId, RoleId: id }),
          attributes: ['Id'],
          ...LOCK.COMMITTED,
        });
        if (mine) throw new ForbiddenError("You can't change a role you hold.");
        await m().RolePermission.destroy({ where: withTenant(ctx, { RoleId: id }) });
        const written = await writePerms(ctx, id, input.permissions);
        const after = toDto({ ...role, Name: input.name, ...out }, written);
        await audit(ctx, { action: 'ROLE_UPDATED', entity: 'Role', entityId: id, before, after });
        return after;
      });
    } catch (err) {
      if (err instanceof UniqueConstraintError) throw duplicate();
      throw err;
    }
  }

  async function remove(ctx, id, { rowVersion }) {
    assertTenantWide(ctx);
    return withTransaction(ctx, async () => {
      const role = await writable(ctx, id, rowVersion);
      const before = toDto(role, (await permsOf(ctx, [id])).get(id));
      assertWithinCaller(ctx, before.permissions);
      // CAS first (X lock), then look for holders with a locking read (D40).
      await casRole(ctx, id, rowVersion, {});
      const holder = await m().UserRole.findOne({
        where: withTenant(ctx, { RoleId: id }),
        attributes: ['Id'],
        ...LOCK.COMMITTED,
      });
      if (holder)
        throw new ConflictError(CODES.CONFLICT, 'Users still hold this role. Remove it from them first.', {
          reason: 'IN_USE',
          usedBy: 'user',
        });
      await m().RolePermission.destroy({ where: withTenant(ctx, { RoleId: id }) });
      await m().Role.destroy({ where: withTenant(ctx, { Id: id, IsSystem: false }) });
      await audit(ctx, { action: 'ROLE_DELETED', entity: 'Role', entityId: id, before });
    });
  }

  return { list, get, create, update, remove };
}

module.exports = { createRolesService, permsFromRows, beyondCaller, PERM_ATTRS };
