'use strict';
// Sequelize models. Attribute names = PascalCase column names; services map to camelCase JSON.
// Global masters (Country, State, …) get models with the Week 2 master screens.
const { DataTypes } = require('sequelize');
const { defineModel } = require('../defineModel');
const { applyTenantGuard } = require('../tenantGuard');
const { DATETIME2 } = require('../types');

const { INTEGER, BIGINT, STRING, BOOLEAN, TEXT, UUID } = DataTypes;

const audited = {
  CreatedBy: { type: INTEGER, allowNull: true },
  UpdatedBy: { type: INTEGER, allowNull: true },
};
const timestamps = {
  CreatedAtUtc: { type: DATETIME2(), allowNull: false },
  UpdatedAtUtc: { type: DATETIME2(), allowNull: false },
};

function defineModels(sequelize) {
  const Tenant = defineModel(sequelize, 'Tenant', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    Code: { type: STRING(30), allowNull: false },
    Name: { type: STRING(150), allowNull: false },
    Status: { type: STRING(20), allowNull: false },
    LogoPath: { type: STRING(300) },
    PrimaryColor: { type: STRING(7) },
    SecondaryColor: { type: STRING(7) },
    DefaultTimeZone: { type: STRING(64), allowNull: false },
    SupportEmail: { type: STRING(254) },
    ...timestamps,
    ...audited,
  });
  applyTenantGuard(Tenant, 'Id');

  const TenantDomain = defineModel(sequelize, 'TenantDomain', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Host: { type: STRING(253), allowNull: false },
    IsPrimary: { type: BOOLEAN, allowNull: false, defaultValue: false },
    ...timestamps,
    ...audited,
  });
  applyTenantGuard(TenantDomain);

  const TenantSetting = defineModel(sequelize, 'TenantSetting', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Key: { type: STRING(50), allowNull: false },
    Value: { type: STRING(500), allowNull: false },
    ...timestamps,
    ...audited,
  });
  applyTenantGuard(TenantSetting);

  const User = defineModel(sequelize, 'User', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: true },
    Email: { type: STRING(254), allowNull: false },
    PasswordHash: { type: STRING(100), allowNull: false },
    Name: { type: STRING(150), allowNull: false },
    Mobile: { type: STRING(20) },
    Status: { type: STRING(20), allowNull: false },
    IsPlatformAdmin: { type: BOOLEAN, allowNull: false, defaultValue: false },
    FailedLoginCount: { type: INTEGER, allowNull: false, defaultValue: 0 },
    FailedWindowStartUtc: { type: DATETIME2() },
    LockedUntilUtc: { type: DATETIME2() },
    LastLoginAtUtc: { type: DATETIME2() },
    PasswordChangedAtUtc: { type: DATETIME2() },
    ...timestamps,
    ...audited,
  });
  applyTenantGuard(User);

  const Role = defineModel(sequelize, 'Role', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Name: { type: STRING(50), allowNull: false },
    IsSystem: { type: BOOLEAN, allowNull: false, defaultValue: false },
    ...timestamps,
    ...audited,
  });
  applyTenantGuard(Role);

  const RolePermission = defineModel(sequelize, 'RolePermission', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    RoleId: { type: INTEGER, allowNull: false },
    Module: { type: STRING(30), allowNull: false },
    CanRead: { type: BOOLEAN, allowNull: false, defaultValue: false },
    CanEdit: { type: BOOLEAN, allowNull: false, defaultValue: false },
    CanDelete: { type: BOOLEAN, allowNull: false, defaultValue: false },
    ...timestamps,
  });
  applyTenantGuard(RolePermission);

  const UserRole = defineModel(
    sequelize,
    'UserRole',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      UserId: { type: INTEGER, allowNull: false },
      RoleId: { type: INTEGER, allowNull: false },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
      CreatedBy: { type: INTEGER },
    },
    { updatedAt: false },
  );
  applyTenantGuard(UserRole);

  const RefreshToken = defineModel(
    sequelize,
    'RefreshToken',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: true },
      UserId: { type: INTEGER, allowNull: false },
      TokenHash: { type: STRING(64), allowNull: false },
      FamilyId: { type: UUID, allowNull: false },
      ExpiresAtUtc: { type: DATETIME2(), allowNull: false },
      RevokedAtUtc: { type: DATETIME2() },
      RevokedReason: { type: STRING(20) },
      ReplacedById: { type: BIGINT },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
    },
    { updatedAt: false },
  );
  applyTenantGuard(RefreshToken);

  const PasswordResetToken = defineModel(
    sequelize,
    'PasswordResetToken',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: true },
      UserId: { type: INTEGER, allowNull: false },
      TokenHash: { type: STRING(64), allowNull: false },
      ExpiresAtUtc: { type: DATETIME2(), allowNull: false },
      UsedAtUtc: { type: DATETIME2() },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
    },
    { updatedAt: false },
  );
  applyTenantGuard(PasswordResetToken);

  const AuditLog = defineModel(
    sequelize,
    'AuditLog',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: true },
      UserId: { type: INTEGER },
      Action: { type: STRING(50), allowNull: false },
      Entity: { type: STRING(50), allowNull: false },
      EntityId: { type: STRING(64) },
      BeforeJson: { type: TEXT },
      AfterJson: { type: TEXT },
      Ip: { type: STRING(45) },
      RequestId: { type: STRING(64) },
      AtUtc: { type: DATETIME2(), allowNull: false },
    },
    { timestamps: false },
  );
  applyTenantGuard(AuditLog);

  const IdempotencyKey = defineModel(
    sequelize,
    'IdempotencyKey',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      PrincipalKey: { type: STRING(40), allowNull: false },
      Scope: { type: STRING(150), allowNull: false },
      Key: { type: STRING(64), allowNull: false },
      RequestHash: { type: STRING(64), allowNull: false },
      Status: { type: STRING(20), allowNull: false },
      ResponseCode: { type: INTEGER },
      ResponseBody: { type: TEXT },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
      ExpiresAtUtc: { type: DATETIME2(), allowNull: false },
    },
    { updatedAt: false },
  );
  applyTenantGuard(IdempotencyKey);

  const EmailOutbox = defineModel(sequelize, 'EmailOutbox', {
    Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: true },
    To: { type: STRING(254), allowNull: false },
    TemplateKey: { type: STRING(50), allowNull: false },
    PayloadJson: { type: TEXT, allowNull: false },
    Status: { type: STRING(20), allowNull: false },
    Attempts: { type: INTEGER, allowNull: false, defaultValue: 0 },
    NextAttemptAtUtc: { type: DATETIME2(), allowNull: false },
    LastError: { type: STRING(1000) },
    SentAtUtc: { type: DATETIME2() },
    ...timestamps,
  });
  applyTenantGuard(EmailOutbox);

  // Associations used by includes.
  Tenant.hasMany(TenantDomain, { foreignKey: 'TenantId', as: 'domains' });
  User.hasMany(UserRole, { foreignKey: 'UserId', as: 'userRoles' });
  UserRole.belongsTo(Role, { foreignKey: 'RoleId', as: 'role' });
  Role.hasMany(RolePermission, { foreignKey: 'RoleId', as: 'permissions' });

  return {
    Tenant,
    TenantDomain,
    TenantSetting,
    User,
    Role,
    RolePermission,
    UserRole,
    RefreshToken,
    PasswordResetToken,
    AuditLog,
    IdempotencyKey,
    EmailOutbox,
  };
}

module.exports = { defineModels };
