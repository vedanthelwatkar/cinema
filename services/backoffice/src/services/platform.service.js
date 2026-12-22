'use strict';
// Platform administration (cross-tenant). Every function runs under withSystemContext (RLS
// Bypass, reason logged) and is audited. Callers must be platform admins (route middleware).
const { withSystemContext, getModels, Op, UniqueConstraintError } = require('@cbp/db');
const { escapeLike } = require('@cbp/common/pagination');
const { audit } = require('@cbp/common/audit');
const { INVITED_SENTINEL } = require('@cbp/common/auth/passwords');
const { buildResetLink } = require('./resetLinks');
const {
  ValidationError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
  CODES,
} = require('@cbp/common/errors');

/** Second wall behind requirePlatformAdmin() on /platform routes (R14, A3.1). */
function assertPlatformAdmin(ctx) {
  if (!ctx || !ctx.isPlatformAdmin)
    throw new ForbiddenError('Only platform administrators can manage tenants.');
}
const { toFindOptions, pageResult } = require('@cbp/common/pagination');
const {
  SYSTEM_ROLES,
  TENANT_SETTING_DEFAULTS,
  TENANT_STATUS,
  USER_STATUS,
  ACTIONS,
  SYSTEM_SALES_CHANNELS,
  TENANT_DEFAULT_MASTERS,
} = require('@cbp/common/constants');
const { TENANT_SORT } = require('../validators/platform.validators');

const TENANT_ATTRS = [
  'Id',
  'Code',
  'Name',
  'Status',
  'DefaultTimeZone',
  'SupportEmail',
  'PrimaryColor',
  'SecondaryColor',
  'LogoPath',
  'CreatedAtUtc',
];

function toTenantDto(t, domains, settings) {
  const dto = {
    id: t.Id,
    code: t.Code,
    name: t.Name,
    status: t.Status,
    defaultTimeZone: t.DefaultTimeZone,
    supportEmail: t.SupportEmail || null,
    primaryColor: t.PrimaryColor || null,
    secondaryColor: t.SecondaryColor || null,
    logoPath: t.LogoPath || null,
    createdAtUtc: new Date(t.CreatedAtUtc).toISOString(),
  };
  if (domains) dto.domains = domains.map((d) => ({ host: d.Host, isPrimary: Boolean(d.IsPrimary) }));
  if (settings) dto.settings = Object.fromEntries(settings.map((s) => [s.Key, s.Value]));
  return dto;
}

function duplicateError(err) {
  const fields = (err.errors || []).map((e) => e.path).filter(Boolean);
  const text = String((err.parent && err.parent.message) || err.message);
  let field = 'unknown';
  if (/UQ_Tenant_Code/.test(text) || fields.includes('Code')) field = 'code';
  else if (/UQ_TenantDomain_Host/.test(text) || fields.includes('Host')) field = 'domains';
  else if (/UQ_User_Email/.test(text) || fields.includes('Email')) field = 'admin.email';
  return new ConflictError(CODES.DUPLICATE, 'A value that must be unique is already in use.', { field });
}

/**
 * A2.13: the first tenant_admin is invited like every other user (D41): no password is set or
 * known by the platform admin; a USER_INVITE link (24 h) is queued in the same transaction.
 * @param {{ env: object }} deps ADMIN_APP_URL and CREDENTIALS_ENCRYPTION_KEY for the link
 */
async function createTenant(ctx, input, { env }) {
  assertPlatformAdmin(ctx);
  const zoneProblem = () =>
    new ValidationError('Unknown or inactive time zone.', [
      {
        path: 'body.defaultTimeZone',
        message: 'must be an active time zone from the TimeZone master',
        type: 'any.only',
      },
    ]);

  try {
    return await withSystemContext('platform:tenants:create', async () => {
      const {
        Tenant,
        TenantDomain,
        Role,
        RolePermission,
        TenantSetting,
        User,
        UserRole,
        SalesChannel,
        CinemaTier,
        CinemaRating,
        PasswordResetToken,
        EmailOutbox,
      } = getModels();
      // Exact spelling: the database collation is case-insensitive, the zone name is not.
      const zone = await getModels().TimeZone.findOne({
        attributes: ['IanaName'],
        where: { IanaName: input.defaultTimeZone, IsActive: true },
      });
      if (!zone || zone.IanaName !== input.defaultTimeZone) throw zoneProblem();
      const by = ctx.userId;
      const tenant = await Tenant.create({
        Code: input.code,
        Name: input.name,
        Status: TENANT_STATUS.ACTIVE,
        DefaultTimeZone: input.defaultTimeZone,
        SupportEmail: input.supportEmail || null,
        PrimaryColor: input.primaryColor || null,
        SecondaryColor: input.secondaryColor || null,
        CreatedBy: by,
        UpdatedBy: by,
      });
      const TenantId = tenant.Id;

      const domains = input.domains.map((Host, i) => ({
        TenantId,
        Host,
        IsPrimary: i === 0,
        CreatedBy: by,
        UpdatedBy: by,
      }));
      if (domains.length) await TenantDomain.bulkCreate(domains);

      const roles = await Role.bulkCreate(
        Object.keys(SYSTEM_ROLES).map((Name) => ({
          TenantId,
          Name,
          IsSystem: true,
          CreatedBy: by,
          UpdatedBy: by,
        })),
        { returning: true },
      );
      const permissions = roles.flatMap((role) =>
        Object.entries(SYSTEM_ROLES[role.Name]).map(([Module, actions]) => ({
          TenantId,
          RoleId: role.Id,
          Module,
          CanRead: actions.includes(ACTIONS.read),
          CanEdit: actions.includes(ACTIONS.edit),
          CanDelete: actions.includes(ACTIONS.delete),
          CreatedBy: by,
          UpdatedBy: by,
        })),
      );
      await RolePermission.bulkCreate(permissions);

      const settings = Object.entries(TENANT_SETTING_DEFAULTS).map(([Key, Value]) => ({
        TenantId,
        Key,
        Value,
        CreatedBy: by,
        UpdatedBy: by,
      }));
      await TenantSetting.bulkCreate(settings);

      // System sales channels (IsSystem: can't be renamed or deactivated).
      await SalesChannel.bulkCreate(
        SYSTEM_SALES_CHANNELS.map((c) => ({
          TenantId,
          Code: c.code,
          Name: c.name,
          ChannelType: c.channelType,
          IsSystem: true,
          IsActive: true,
          CreatedBy: by,
          UpdatedBy: by,
        })),
        {
          fields: [
            'TenantId',
            'Code',
            'Name',
            'ChannelType',
            'IsSystem',
            'IsActive',
            'CreatedBy',
            'UpdatedBy',
          ],
        },
      );

      // Default cinema tiers and ratings (scope v2; ordinary rows the tenant can edit).
      const defaults = (rows, withSort) =>
        rows.map((r) => ({
          TenantId,
          Code: r.code,
          Name: r.name,
          ...(withSort ? { SortOrder: r.sortOrder } : {}),
          CreatedBy: by,
          UpdatedBy: by,
        }));
      await CinemaTier.bulkCreate(defaults(TENANT_DEFAULT_MASTERS.CinemaTier, false), {
        fields: ['TenantId', 'Code', 'Name', 'CreatedBy', 'UpdatedBy'],
      });
      await CinemaRating.bulkCreate(defaults(TENANT_DEFAULT_MASTERS.CinemaRating, true), {
        fields: ['TenantId', 'Code', 'Name', 'SortOrder', 'CreatedBy', 'UpdatedBy'],
      });

      const admin = await User.create({
        TenantId,
        Email: input.admin.email,
        PasswordHash: INVITED_SENTINEL, // not a hash: nothing verifies until the invite is used
        Name: input.admin.name,
        Status: USER_STATUS.ACTIVE,
        IsPlatformAdmin: false,
        CreatedBy: by,
        UpdatedBy: by,
      });
      const tenantAdmin = roles.find((r) => r.Name === 'tenant_admin');
      await UserRole.create({ TenantId, UserId: admin.Id, RoleId: tenantAdmin.Id, CreatedBy: by });

      // A2.13: the invite, in this transaction (no cooldown or cap applies to a new user).
      const link = buildResetLink(env, { name: input.admin.name, templateKey: 'USER_INVITE' });
      const token = {
        TenantId,
        UserId: admin.Id,
        TokenHash: link.tokenHash,
        ExpiresAtUtc: new Date(Date.now() + link.ttlMinutes * 60000),
      };
      await PasswordResetToken.create(token, { fields: Object.keys(token) });
      const mail = {
        TenantId,
        To: input.admin.email,
        TemplateKey: 'USER_INVITE',
        PayloadJson: link.payloadJson,
      };
      await EmailOutbox.create(mail, { fields: Object.keys(mail) });

      const dto = toTenantDto(tenant, domains, settings);
      await audit(
        { ...ctx, tenantId: TenantId },
        {
          action: 'TENANT_CREATED',
          entity: 'Tenant',
          entityId: TenantId,
          after: {
            ...dto,
            admin: { id: admin.Id, email: input.admin.email, name: input.admin.name, invited: true },
          },
        },
      );
      return {
        ...dto,
        admin: { id: admin.Id, email: input.admin.email, name: input.admin.name, invited: true },
      };
    });
  } catch (err) {
    if (err instanceof UniqueConstraintError) throw duplicateError(err);
    throw err;
  }
}

async function listTenants(ctx, query) {
  assertPlatformAdmin(ctx);
  return withSystemContext('platform:tenants:list', async () => {
    const { Tenant } = getModels();
    const where = {};
    if (query.status) where.Status = query.status;
    if (query.q) {
      const like = `%${escapeLike(query.q)}%`;
      where[Op.or] = [{ Name: { [Op.like]: like } }, { Code: { [Op.like]: like } }];
    }
    const { rows, count } = await Tenant.findAndCountAll({
      where,
      attributes: TENANT_ATTRS,
      skipTenantCheck: 'platform:tenants:list',
      ...toFindOptions(query, TENANT_SORT),
    });
    await audit(ctx, {
      action: 'TENANTS_LISTED',
      entity: 'Tenant',
      after: { page: query.page, q: query.q || null },
    });
    return pageResult(
      rows.map((t) => toTenantDto(t)),
      count,
      query,
    );
  });
}

async function getTenant(ctx, id) {
  assertPlatformAdmin(ctx);
  return withSystemContext('platform:tenants:get', async () => {
    const { Tenant, TenantDomain, TenantSetting } = getModels();
    const tenant = await Tenant.findOne({ where: { Id: id }, attributes: TENANT_ATTRS });
    if (!tenant) throw new NotFoundError();
    const [domains, settings] = [
      await TenantDomain.findAll({
        where: { TenantId: id },
        attributes: ['Host', 'IsPrimary'],
        order: [['Id', 'ASC']],
      }),
      await TenantSetting.findAll({
        where: { TenantId: id },
        attributes: ['Key', 'Value'],
        order: [['Key', 'ASC']],
      }),
    ];
    await audit({ ...ctx, tenantId: id }, { action: 'TENANT_VIEWED', entity: 'Tenant', entityId: id });
    return toTenantDto(tenant, domains, settings);
  });
}

module.exports = { createTenant, listTenants, getTenant, toTenantDto };
