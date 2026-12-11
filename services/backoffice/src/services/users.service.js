'use strict';
// Staff users of a tenant (docs/backoffice.md → Tenant & users; tenancy-and-security.md →
// Authorization). Module Users. Every read and write runs in withTransaction(ctx) (RLS), every
// write is audited in the same transaction. Rules (D41):
//   - an admin never sets a password: create queues an invite, reset queues a reset email,
//     both through the existing PasswordResetToken + EmailOutbox flow;
//   - nobody changes their own roles, cinemas or status;
//   - nobody grants or removes a role holding a permission they don't hold;
//   - a cinema-restricted caller (ctx.cinemaIds) sees users sharing one of their cinemas, can
//     only manage users entirely inside their scope, assigns only their cinemas and never
//     grants or removes a tenant-wide role (that would widen someone's scope);
//   - the tenant keeps at least one active tenant_admin: the system role row is the mutex
//     (LOCK.UPDATE), the count after the change uses locking reads (D40 pattern);
//   - email is unique platform-wide (D13): 409 DUPLICATE without saying where it is used.
const {
  withTransaction,
  withTenant,
  getModels,
  Op,
  LOCK,
  literal,
  UniqueConstraintError,
  getSequelize,
  QueryTypes,
} = require('@cbp/db');
const system = require('@cbp/db/system');
const { audit } = require('@cbp/common/audit');
const { INVITED_SENTINEL, verifyPassword } = require('@cbp/common/auth/passwords');
const { toFindOptions, pageResult } = require('@cbp/common/pagination');
const { TENANT_WIDE_ROLES, ACTIONS } = require('@cbp/common/constants');
const {
  NotFoundError,
  ForbiddenError,
  ConflictError,
  ValidationError,
  CODES,
} = require('@cbp/common/errors');
const { escapeLike, stale, rowVersionOf } = require('../masters/createMasterService');
// Admin-triggered reset: same life as a self-service reset (tenancy-and-security.md).
const { buildResetLink, INVITE_TTL_MINUTES } = require('./resetLinks');

// A53: the assignment list loads at most this many roles (and their permissions).
const MAX_ASSIGNABLE_ROLES = 200;

// A53: is there still an active tenant admin? One TOP 1 semi-join instead of every admin link
// loaded into an IN list. READCOMMITTEDLOCK on BOTH tables (a model include would hint only the
// main table): under RCSI a plain read could miss a demotion or deactivation committed just now.
const ADMIN_REMAINS_SQL = `SELECT TOP 1 u.Id
FROM dbo.UserRole ur WITH (READCOMMITTEDLOCK)
JOIN dbo.[User] u WITH (READCOMMITTEDLOCK) ON u.TenantId = ur.TenantId AND u.Id = ur.UserId
WHERE ur.TenantId = :tenantId AND ur.RoleId = :roleId AND u.Status = 'ACTIVE';`;

const TENANT_ADMIN = 'tenant_admin';
const USER_ATTRS = [
  'Id',
  'Email',
  'Name',
  'Mobile',
  'Status',
  'LastLoginAtUtc',
  'LockedUntilUtc',
  'RowVersion',
  'CreatedAtUtc',
  'UpdatedAtUtc',
];
const SORT = {
  name: 'Name',
  email: 'Email',
  createdAt: 'CreatedAtUtc',
  lastLogin: 'LastLoginAtUtc',
  id: 'Id',
};

const iso = (v) => (v ? new Date(v).toISOString() : null);
const fieldError = (path, message, type = 'any.invalid') =>
  new ValidationError('Request validation failed.', [{ path, message, type }]);

function toDto(u, roles, cinemaIds) {
  const r = typeof u.get === 'function' ? u.get({ plain: true }) : u;
  return {
    id: r.Id,
    email: r.Email,
    name: r.Name,
    mobile: r.Mobile || null,
    status: r.Status,
    lastLoginAtUtc: iso(r.LastLoginAtUtc),
    lockedUntilUtc: iso(r.LockedUntilUtc),
    roles,
    ...(cinemaIds ? { cinemaIds } : {}),
    rowVersion: rowVersionOf(r).toString('base64'),
    createdAtUtc: iso(r.CreatedAtUtc),
    updatedAtUtc: iso(r.UpdatedAtUtc),
  };
}

/** Caller holds module:action (from the principal loaded this request). */
const holds = (ctx, module, action) => ((ctx.permissions || {})[module] || []).includes(action);
const restricted = (ctx) => ctx.cinemaIds !== null;
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * @param {{ env: { BCRYPT_COST: number, ADMIN_APP_URL: string, CREDENTIALS_ENCRYPTION_KEY?: string } }} deps
 */
function createUsersService({ env }) {
  const m = () => getModels();

  // ---- reads ---------------------------------------------------------------------------------

  /** Roles of these users: two batched queries, no include. Map userId → [{id,name,isSystem}]. */
  async function rolesOf(ctx, userIds) {
    const out = new Map(userIds.map((id) => [id, []]));
    if (!userIds.length) return out;
    const links = await m().UserRole.findAll({
      where: withTenant(ctx, { UserId: { [Op.in]: userIds } }),
      attributes: ['UserId', 'RoleId'],
    });
    const roleIds = [...new Set(links.map((l) => l.RoleId))];
    if (!roleIds.length) return out;
    const roles = await m().Role.findAll({
      where: withTenant(ctx, { Id: { [Op.in]: roleIds } }),
      attributes: ['Id', 'Name', 'IsSystem'],
    });
    const byId = new Map(roles.map((r) => [r.Id, { id: r.Id, name: r.Name, isSystem: Boolean(r.IsSystem) }]));
    for (const l of links) if (byId.has(l.RoleId)) out.get(l.UserId).push(byId.get(l.RoleId));
    for (const list of out.values()) list.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  async function cinemasOf(ctx, userId) {
    const rows = await m().UserCinema.findAll({
      where: withTenant(ctx, { UserId: userId }),
      attributes: ['CinemaId'],
      order: [['CinemaId', 'ASC']],
    });
    return rows.map((r) => r.CinemaId);
  }

  /** Restricted callers only see users that share one of their cinemas (semi-join). */
  function visibilityInclude(ctx, cinemaIds) {
    if (!cinemaIds) return [];
    return [
      {
        association: 'userCinemas',
        where: withTenant(ctx, { CinemaId: { [Op.in]: cinemaIds.length ? cinemaIds : [-1] } }),
        attributes: [],
        required: true,
      },
    ];
  }

  async function findVisible(ctx, id, attributes = USER_ATTRS, lock = {}) {
    const row = await m().User.findOne({
      where: withTenant(ctx, { Id: id, IsPlatformAdmin: false }),
      attributes,
      include: visibilityInclude(ctx, restricted(ctx) ? ctx.cinemaIds : null),
      ...lock,
    });
    if (!row) throw new NotFoundError();
    return row;
  }

  async function list(ctx, query) {
    return withTransaction(ctx, async () => {
      const where = { IsPlatformAdmin: false };
      if (query.status) where.Status = query.status;
      if (query.q) {
        const like = `%${escapeLike(query.q)}%`;
        where[Op.or] = [{ Name: { [Op.like]: like } }, { Email: { [Op.like]: like } }];
      }
      let cinemaFilter = restricted(ctx) ? [...ctx.cinemaIds] : null;
      if (query.cinemaId !== undefined)
        cinemaFilter = cinemaFilter ? cinemaFilter.filter((c) => c === query.cinemaId) : [query.cinemaId];
      const include = visibilityInclude(ctx, cinemaFilter);
      if (query.roleId !== undefined)
        include.push({
          association: 'userRoles',
          where: withTenant(ctx, { RoleId: query.roleId }),
          attributes: [],
          required: true,
        });
      const { rows, count } = await m().User.findAndCountAll({
        where: withTenant(ctx, where),
        attributes: USER_ATTRS,
        include,
        distinct: true,
        col: 'Id',
        ...toFindOptions(query, SORT),
      });
      const roles = await rolesOf(
        ctx,
        rows.map((r) => r.Id),
      );
      return pageResult(
        rows.map((r) => toDto(r, roles.get(r.Id))),
        count,
        query,
      );
    });
  }

  /** A4: a cinema-restricted caller sees only the cinemas they share with the user; the others
   * would name cinemas that are 404 to them. */
  const dtoOf = (ctx, row, roles, cinemaIds) =>
    toDto(row, roles, restricted(ctx) ? cinemaIds.filter((c) => ctx.cinemaIds.includes(c)) : cinemaIds);

  async function detail(ctx, id) {
    const row = await findVisible(ctx, id);
    const roles = await rolesOf(ctx, [id]);
    return dtoOf(ctx, row, roles.get(id), await cinemasOf(ctx, id));
  }

  /** A54/R20: the row after a CAS, from what was loaded plus the CAS's own OUTPUT (no re-read). */
  const plainOf = (row) => (typeof row.get === 'function' ? row.get({ plain: true }) : row);
  const afterCas = (row, values, out) => ({ ...plainOf(row), ...values, ...out });

  function get(ctx, id) {
    return withTransaction(ctx, () => detail(ctx, id));
  }

  // ---- write guards --------------------------------------------------------------------------

  function notSelf(ctx, id, what) {
    if (id === ctx.userId) throw new ForbiddenError(`You can't change your own ${what}.`);
  }

  /**
   * The target user, visible and, for a restricted caller, entirely inside their scope: every
   * cinema of the user is one of the caller's, and the user holds no tenant-wide role. Any
   * caller must also hold every permission the target holds: otherwise changing the target's
   * email and sending a reset (or deactivating them) would reach rights the caller lacks.
   */
  async function writableTarget(ctx, id) {
    const row = await findVisible(ctx, id);
    const roles = (await rolesOf(ctx, [id])).get(id);
    // A31: hold the target's roles until commit, so a concurrent role edit that adds a
    // permission either finished before the permission check below or waits for this change.
    if (roles.length)
      await m().Role.findAll({
        where: withTenant(ctx, { Id: { [Op.in]: roles.map((r) => r.id) } }),
        attributes: ['Id'],
        ...LOCK.HOLD,
      });
    const cinemaIds = await cinemasOf(ctx, id);
    if (restricted(ctx)) {
      const outside = cinemaIds.some((c) => !ctx.cinemaIds.includes(c));
      const wide = roles.some((r) => r.isSystem && TENANT_WIDE_ROLES.includes(r.name));
      if (outside || wide)
        throw new ForbiddenError(
          'This user works outside your cinemas; a tenant-wide user must change them.',
        );
    }
    const gap = await missingPermission(ctx, roles);
    if (gap)
      throw new ForbiddenError(
        `You can't change this user: their ${gap.role} role holds ${gap.module}:${gap.action}, which you don't.`,
      );
    return { row, existing: row.get({ plain: true }), roles, cinemaIds };
  }

  function assertRowVersion(row, rv) {
    if (!Buffer.from(rv, 'base64').equals(rowVersionOf(row))) throw stale();
  }

  /**
   * Roles by id, same tenant, read with LOCK.HOLD (a concurrent role delete waits for us and
   * then sees the assignment, D40). Unknown ids → 400 on the item.
   */
  async function loadRoles(ctx, roleIds) {
    if (!roleIds.length) return [];
    const rows = await m().Role.findAll({
      where: withTenant(ctx, { Id: { [Op.in]: roleIds } }),
      attributes: ['Id', 'Name', 'IsSystem'],
      ...LOCK.HOLD,
    });
    const found = new Set(rows.map((r) => r.Id));
    const details = roleIds
      .map((rid, i) => [rid, i])
      .filter(([rid]) => !found.has(rid))
      .map(([, i]) => ({ path: `body.roleIds.${i}`, message: 'does not exist', type: 'ref.invalid' }));
    if (details.length) throw new ValidationError('Request validation failed.', details);
    return rows.map((r) => ({ id: r.Id, name: r.Name, isSystem: Boolean(r.IsSystem) }));
  }

  /**
   * The caller must hold every permission of every role they add or remove; a restricted
   * caller can't touch tenant-wide roles. One query for all the roles' permissions.
   */
  async function assertCanGrant(ctx, roles) {
    if (!roles.length) return;
    if (restricted(ctx)) {
      const wide = roles.find((r) => r.isSystem && TENANT_WIDE_ROLES.includes(r.name));
      if (wide)
        throw new ForbiddenError(`Only a tenant-wide user can grant or remove the ${wide.name} role.`);
    }
    const gap = await missingPermission(ctx, roles);
    if (gap)
      throw new ForbiddenError(
        `You can't grant or remove the ${gap.role} role: it holds ${gap.module}:${gap.action}, which you don't.`,
      );
  }

  /** First (role, module, action) of `roles` the caller doesn't hold; null if none. One query. */
  async function missingPermission(ctx, roles) {
    if (!roles.length) return null;
    const perms = await m().RolePermission.findAll({
      where: withTenant(ctx, { RoleId: { [Op.in]: roles.map((r) => r.id) } }),
      attributes: ['RoleId', 'Module', 'CanRead', 'CanEdit', 'CanDelete'],
    });
    for (const p of perms) {
      const need = [
        p.CanRead && ACTIONS.read,
        p.CanEdit && ACTIONS.edit,
        p.CanDelete && ACTIONS.delete,
      ].filter(Boolean);
      const action = need.find((a) => !holds(ctx, p.Module, a));
      if (action) return { role: roles.find((r) => r.id === p.RoleId).name, module: p.Module, action };
    }
    return null;
  }

  /**
   * Active cinemas of the tenant (HOLD), inside the caller's scope. `keep` (already assigned)
   * are not re-checked. Else 400 on the item, indexed as in the body.
   */
  async function assertCinemas(ctx, cinemaIds, keep = []) {
    const toCheck = cinemaIds.filter((c) => !keep.includes(c));
    if (!toCheck.length) return;
    const inScope = toCheck.filter((c) => !restricted(ctx) || ctx.cinemaIds.includes(c));
    const rows = inScope.length
      ? await m().Cinema.findAll({
          where: withTenant(ctx, { Id: { [Op.in]: inScope }, IsActive: true }),
          attributes: ['Id'],
          ...LOCK.HOLD,
        })
      : [];
    const ok = new Set([...rows.map((r) => r.Id), ...keep]);
    const details = cinemaIds
      .map((c, i) => [c, i])
      .filter(([c]) => !ok.has(c))
      .map(([, i]) => ({
        path: `body.cinemaIds.${i}`,
        message: 'does not exist, is inactive or is outside your cinemas',
        type: 'ref.invalid',
      }));
    if (details.length) throw new ValidationError('Request validation failed.', details);
  }

  /** Mutex for "last active tenant_admin": the tenant's system role row, UPDLOCK to commit. */
  async function lockAdminRole(ctx) {
    const role = await m().Role.findOne({
      where: withTenant(ctx, { Name: TENANT_ADMIN, IsSystem: true }),
      attributes: ['Id'],
      ...LOCK.UPDATE,
    });
    return role ? role.Id : null;
  }

  /** After the change, with locking reads: at least one active tenant_admin remains. */
  async function assertAdminRemains(ctx, adminRoleId) {
    const [active] = await getSequelize().query(ADMIN_REMAINS_SQL, {
      replacements: { tenantId: ctx.tenantId, roleId: adminRoleId },
      type: QueryTypes.SELECT,
    });
    if (!active)
      throw new ConflictError(
        CODES.CONFLICT,
        'The tenant must keep at least one active tenant admin. Make someone else a tenant admin first.',
        { reason: 'LAST_ADMIN' },
      );
  }

  /** Compare-and-set; returns the new { RowVersion, UpdatedAtUtc } (OUTPUT INSERTED, A54). */
  async function casUser(ctx, id, rv, values) {
    const [n, rows] = await m().User.update(
      { ...values, UpdatedBy: ctx.userId },
      {
        where: withTenant(ctx, { Id: id, RowVersion: Buffer.from(rv, 'base64') }),
        fields: [...Object.keys(values), 'UpdatedBy', 'UpdatedAtUtc'],
        returning: ['RowVersion', 'UpdatedAtUtc'],
      },
    );
    if (n !== 1) throw stale();
    const out = plainOf(rows[0]);
    return { RowVersion: out.RowVersion, UpdatedAtUtc: out.UpdatedAtUtc };
  }

  const duplicateEmail = () =>
    new ConflictError(CODES.DUPLICATE, 'This email is already in use.', { field: 'email' });

  async function queueReset(ctx, user, templateKey) {
    const link = buildResetLink(env, { name: user.Name, templateKey });
    return system.createPasswordReset({
      userId: user.Id,
      tenantId: ctx.tenantId,
      tokenHash: link.tokenHash,
      ttlMinutes: link.ttlMinutes,
      to: user.Email,
      templateKey,
      payloadJson: link.payloadJson, // A10: sealed; the link is a password until it expires
      dailyCap: null, // an admin's link is never blocked by links strangers requested (cooldown still applies)
    });
  }

  // ---- writes --------------------------------------------------------------------------------

  async function create(ctx, input) {
    if (restricted(ctx) && !input.cinemaIds.length)
      throw fieldError('body.cinemaIds', 'assign at least one of your cinemas', 'any.required');
    // Not a hash at all (A42): no password matches it, and it costs no bcrypt work. The user
    // sets their own through the invite link.
    const placeholder = INVITED_SENTINEL;
    try {
      return await withTransaction(ctx, async () => {
        const roles = await loadRoles(ctx, input.roleIds);
        await assertCanGrant(ctx, roles);
        await assertCinemas(ctx, input.cinemaIds);
        const values = {
          TenantId: ctx.tenantId,
          Email: input.email,
          Name: input.name,
          Mobile: input.mobile,
          PasswordHash: placeholder,
          Status: 'ACTIVE',
          IsPlatformAdmin: false,
          FailedLoginCount: 0,
          CreatedBy: ctx.userId,
          UpdatedBy: ctx.userId,
        };
        const user = await m().User.create(values, { fields: Object.keys(values) });
        if (input.roleIds.length)
          await m().UserRole.bulkCreate(
            input.roleIds.map((RoleId) => ({
              TenantId: ctx.tenantId,
              UserId: user.Id,
              RoleId,
              CreatedBy: ctx.userId,
            })),
          );
        if (input.cinemaIds.length)
          await m().UserCinema.bulkCreate(
            input.cinemaIds.map((CinemaId) => ({
              TenantId: ctx.tenantId,
              UserId: user.Id,
              CinemaId,
              CreatedBy: ctx.userId,
            })),
          );
        await queueReset(ctx, { Id: user.Id, Email: input.email, Name: input.name }, 'USER_INVITE');
        const dto = await detail(ctx, user.Id);
        await audit(ctx, { action: 'USER_CREATED', entity: 'User', entityId: user.Id, after: dto });
        return dto;
      });
    } catch (err) {
      if (err instanceof UniqueConstraintError) throw duplicateEmail();
      throw err;
    }
  }

  /**
   * A2.1: changing your own email needs your current password. Checked before (and outside) the
   * update's transaction, so a wrong guess stays counted (system.beginLoginAttempt: the same
   * counter and lock as the login) even though the update is refused.
   */
  async function assertCurrentPassword(ctx, id, input) {
    if (id !== ctx.userId) return;
    const me = await withTransaction(ctx, () => findVisible(ctx, id, ['Id', 'Email', 'PasswordHash']));
    if (input.email.toLowerCase() === String(me.Email).toLowerCase()) return;
    const refuse = (message) =>
      new ValidationError('Request validation failed.', [
        { path: 'body.currentPassword', message, type: 'password.current' },
      ]);
    if (!input.currentPassword) throw refuse('is required to change your own email');
    const attempt = await system.beginLoginAttempt({ userId: id, tenantId: ctx.tenantId });
    const ok = await verifyPassword(
      input.currentPassword,
      attempt.allowed ? me.PasswordHash : INVITED_SENTINEL,
      env.BCRYPT_COST,
    );
    if (!ok || !attempt.allowed) throw refuse('is not your current password');
    // Right password: end the failure window, as a login would (the check counted an attempt).
    await system.clearLoginFailures({ userId: id, tenantId: ctx.tenantId });
  }

  async function update(ctx, id, input) {
    await assertCurrentPassword(ctx, id, input);
    try {
      return await withTransaction(ctx, async () => {
        const target =
          id === ctx.userId ? { row: await findVisible(ctx, id), roles: [] } : await writableTarget(ctx, id);
        const { row } = target;
        assertRowVersion(row, input.rowVersion);
        // A54/R20: the target is already loaded; only a self-edit still needs its roles/cinemas.
        const roles = id === ctx.userId ? (await rolesOf(ctx, [id])).get(id) : target.roles;
        const cinemaIds = id === ctx.userId ? await cinemasOf(ctx, id) : target.cinemaIds;
        const before = dtoOf(ctx, row, roles, cinemaIds);
        const emailChanged = input.email.toLowerCase() !== String(row.Email).toLowerCase();
        // A2.1: a tenant admin's address is theirs to change: a peer re-emailing it and then
        // sending a reset would take the account over.
        if (emailChanged && target.roles.some((r) => r.isSystem && r.name === 'tenant_admin'))
          throw new ForbiddenError('Only a tenant admin changes their own email.');
        const out = await casUser(ctx, id, input.rowVersion, {
          Email: input.email,
          Name: input.name,
          Mobile: input.mobile,
          // A6: access tokens issued to the old address stop working at once.
          ...(emailChanged ? { TokenVersion: literal('TokenVersion + 1') } : {}),
        });
        if (emailChanged) {
          // A2.1: the old address hears about it (if this wasn't them, they can act).
          const notice = {
            TenantId: ctx.tenantId,
            To: row.Email,
            TemplateKey: 'EMAIL_CHANGED',
            PayloadJson: JSON.stringify({
              name: input.name,
              changedBy: ctx.userId === id ? 'self' : 'admin',
            }),
          };
          await m().EmailOutbox.create(notice, { fields: Object.keys(notice) });
          // Links and sessions issued for the old address die with it (a mistyped invite must
          // not set the password of the corrected account). Send a new reset if needed.
          const now = new Date();
          await m().PasswordResetToken.update(
            { UsedAtUtc: now },
            { where: withTenant(ctx, { UserId: id, UsedAtUtc: null }), fields: ['UsedAtUtc'] },
          );
          await m().RefreshToken.update(
            { RevokedAtUtc: now, RevokedReason: 'ADMIN' },
            {
              where: withTenant(ctx, { UserId: id, RevokedAtUtc: null }),
              fields: ['RevokedAtUtc', 'RevokedReason'],
            },
          );
        }
        const changed = { Email: input.email, Name: input.name, Mobile: input.mobile };
        const after = dtoOf(ctx, afterCas(row, changed, out), roles, cinemaIds);
        await audit(ctx, { action: 'USER_UPDATED', entity: 'User', entityId: id, before, after });
        return after;
      });
    } catch (err) {
      if (err instanceof UniqueConstraintError) throw duplicateEmail();
      throw err;
    }
  }

  async function setStatus(ctx, id, { rowVersion }, active) {
    notSelf(ctx, id, 'status');
    return withTransaction(ctx, async () => {
      const adminRoleId = active ? null : await lockAdminRole(ctx);
      const { row, existing } = await writableTarget(ctx, id);
      assertRowVersion(row, rowVersion);
      const status = active ? 'ACTIVE' : 'INACTIVE';
      // A6: deactivation ends the access tokens already issued, not only the refresh tokens.
      await casUser(ctx, id, rowVersion, {
        Status: status,
        ...(active ? {} : { TokenVersion: literal('TokenVersion + 1') }),
      });
      if (!active) {
        // Open reset and invite links die with the account (R10); the reset itself also
        // refuses an inactive user, so a later reactivation needs a fresh link.
        await m().PasswordResetToken.update(
          { UsedAtUtc: new Date() },
          { where: withTenant(ctx, { UserId: id, UsedAtUtc: null }), fields: ['UsedAtUtc'] },
        );
        // Every session dies with the account (the principal is also reloaded per request).
        await m().RefreshToken.update(
          { RevokedAtUtc: new Date(), RevokedReason: 'ADMIN' },
          {
            where: withTenant(ctx, { UserId: id, RevokedAtUtc: null }),
            fields: ['RevokedAtUtc', 'RevokedReason'],
          },
        );
        if (adminRoleId) await assertAdminRemains(ctx, adminRoleId);
      }
      await audit(ctx, {
        action: active ? 'USER_ACTIVATED' : 'USER_DEACTIVATED',
        entity: 'User',
        entityId: id,
        before: { status: existing.Status },
        after: { status },
      });
      return detail(ctx, id);
    });
  }

  async function resetPassword(ctx, id) {
    return withTransaction(ctx, async () => {
      const { existing } =
        id === ctx.userId
          ? { existing: (await findVisible(ctx, id)).get({ plain: true }) }
          : await writableTarget(ctx, id);
      if (existing.Status !== 'ACTIVE')
        throw new ConflictError(CODES.CONFLICT, 'Activate the user first.', { reason: 'INACTIVE' });
      const queued = await queueReset(ctx, existing, 'PASSWORD_RESET');
      if (!queued)
        throw new ConflictError(CODES.CONFLICT, 'A reset email was sent less than a minute ago.', {
          reason: 'COOLDOWN',
        });
      await audit(ctx, { action: 'USER_PASSWORD_RESET_SENT', entity: 'User', entityId: id });
      return { message: 'A password reset email has been queued.' };
    });
  }

  async function replaceRoles(ctx, id, { rowVersion, roleIds }) {
    notSelf(ctx, id, 'roles');
    return withTransaction(ctx, async () => {
      const adminRoleId = await lockAdminRole(ctx);
      const { row, roles: current, cinemaIds } = await writableTarget(ctx, id);
      assertRowVersion(row, rowVersion);
      const currentIds = current.map((r) => r.id);
      if (sameSet(currentIds, roleIds)) return dtoOf(ctx, row, current, cinemaIds);
      const next = await loadRoles(ctx, roleIds);
      const added = next.filter((r) => !currentIds.includes(r.id));
      const removed = current.filter((r) => !roleIds.includes(r.id));
      await assertCanGrant(ctx, [...added, ...removed]);
      const before = dtoOf(ctx, row, current, cinemaIds);
      const out = await casUser(ctx, id, rowVersion, {});
      if (removed.length)
        await m().UserRole.destroy({
          where: withTenant(ctx, { UserId: id, RoleId: { [Op.in]: removed.map((r) => r.id) } }),
        });
      if (added.length)
        await m().UserRole.bulkCreate(
          added.map((r) => ({ TenantId: ctx.tenantId, UserId: id, RoleId: r.id, CreatedBy: ctx.userId })),
        );
      if (adminRoleId && removed.some((r) => r.id === adminRoleId))
        await assertAdminRemains(ctx, adminRoleId);
      const roles = [...next].sort((a, b) => a.name.localeCompare(b.name));
      const after = dtoOf(ctx, afterCas(row, {}, out), roles, cinemaIds);
      await audit(ctx, {
        action: 'USER_ROLES_REPLACED',
        entity: 'User',
        entityId: id,
        before: before.roles,
        after: after.roles,
      });
      return after;
    });
  }

  async function replaceCinemas(ctx, id, { rowVersion, cinemaIds }) {
    notSelf(ctx, id, 'cinemas');
    return withTransaction(ctx, async () => {
      const { row, roles, cinemaIds: current } = await writableTarget(ctx, id);
      assertRowVersion(row, rowVersion);
      if (sameSet(current, cinemaIds)) return dtoOf(ctx, row, roles, current);
      if (restricted(ctx) && !cinemaIds.length)
        throw fieldError(
          'body.cinemaIds',
          'keep at least one of your cinemas (or ask a tenant-wide user)',
          'any.required',
        );
      const added = cinemaIds.filter((c) => !current.includes(c));
      const removed = current.filter((c) => !cinemaIds.includes(c));
      await assertCinemas(ctx, cinemaIds, current);
      const out = await casUser(ctx, id, rowVersion, {});
      if (removed.length)
        await m().UserCinema.destroy({
          where: withTenant(ctx, { UserId: id, CinemaId: { [Op.in]: removed } }),
        });
      if (added.length)
        await m().UserCinema.bulkCreate(
          added.map((CinemaId) => ({ TenantId: ctx.tenantId, UserId: id, CinemaId, CreatedBy: ctx.userId })),
        );
      const after = dtoOf(
        ctx,
        afterCas(row, {}, out),
        roles,
        [...cinemaIds].sort((a, b) => a - b),
      );
      await audit(ctx, {
        action: 'USER_CINEMAS_REPLACED',
        entity: 'User',
        entityId: id,
        before: current,
        after: after.cinemaIds,
      });
      return after;
    });
  }

  /** Roles the caller may grant (for the assignment UI): holds every permission of the role. */
  async function assignableRoles(ctx) {
    return withTransaction(ctx, async () => {
      // A53: bounded; a tenant has a handful of roles, MAX_ROLES is far above any real count.
      const roles = await m().Role.findAll({
        where: withTenant(ctx, {}),
        attributes: ['Id', 'Name', 'IsSystem'],
        order: [['Name', 'ASC']],
        limit: MAX_ASSIGNABLE_ROLES,
      });
      const perms = await m().RolePermission.findAll({
        where: withTenant(ctx, { RoleId: { [Op.in]: roles.map((r) => r.Id).concat(-1) } }),
        attributes: ['RoleId', 'Module', 'CanRead', 'CanEdit', 'CanDelete'],
      });
      const denied = new Set();
      for (const p of perms) {
        if (
          (p.CanRead && !holds(ctx, p.Module, ACTIONS.read)) ||
          (p.CanEdit && !holds(ctx, p.Module, ACTIONS.edit)) ||
          (p.CanDelete && !holds(ctx, p.Module, ACTIONS.delete))
        )
          denied.add(p.RoleId);
      }
      return {
        items: roles
          .filter((r) => !denied.has(r.Id))
          .filter((r) => !(restricted(ctx) && r.IsSystem && TENANT_WIDE_ROLES.includes(r.Name)))
          .map((r) => ({ id: r.Id, name: r.Name, isSystem: Boolean(r.IsSystem) })),
      };
    });
  }

  return {
    list,
    get,
    create,
    update,
    setStatus,
    resetPassword,
    replaceRoles,
    replaceCinemas,
    assignableRoles,
  };
}

module.exports = { createUsersService, TENANT_ADMIN, INVITE_TTL_MINUTES, ADMIN_REMAINS_SQL };
