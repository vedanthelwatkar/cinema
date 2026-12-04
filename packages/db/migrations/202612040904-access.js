'use strict';
// Users & access: User, Role, RolePermission, UserRole, RefreshToken, AuditLog, PasswordResetToken.
// Platform admins are User rows with TenantId NULL + IsPlatformAdmin = 1 (D15/D20); NULL-tenant
// rows are visible only under RLS Bypass. Child tables carry TenantId and reference their tenant-
// owned parent through a composite (TenantId, Id) key so a row can never point across tenants.
// UserCinema arrives with the Cinema migration in Week 2 (D17).
const { createTable, createIndex, addTenantRls, dropTablesIfEmpty } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTable(
      qi,
      'dbo.User',
      `CREATE TABLE dbo.[User] (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NULL,
        Email NVARCHAR(254) NOT NULL,
        PasswordHash VARCHAR(100) NOT NULL,
        Name NVARCHAR(150) NOT NULL,
        Mobile VARCHAR(20) NULL,
        Status VARCHAR(20) NOT NULL CONSTRAINT DF_User_Status DEFAULT 'ACTIVE',
        IsPlatformAdmin BIT NOT NULL CONSTRAINT DF_User_IsPlatformAdmin DEFAULT 0,
        FailedLoginCount INT NOT NULL CONSTRAINT DF_User_FailedLoginCount DEFAULT 0,
        FailedWindowStartUtc DATETIME2(3) NULL,
        LockedUntilUtc DATETIME2(3) NULL,
        LastLoginAtUtc DATETIME2(3) NULL,
        PasswordChangedAtUtc DATETIME2(3) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_User_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_User_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_User PRIMARY KEY (Id),
        CONSTRAINT UQ_User_Email UNIQUE (Email),
        CONSTRAINT UQ_User_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT FK_User_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_User_Status CHECK (Status IN ('ACTIVE', 'INACTIVE')),
        CONSTRAINT CK_User_PlatformAdmin CHECK ((IsPlatformAdmin = 1 AND TenantId IS NULL) OR (IsPlatformAdmin = 0 AND TenantId IS NOT NULL)),
        CONSTRAINT CK_User_Email CHECK (Email = LOWER(Email) COLLATE Latin1_General_BIN2 AND Email LIKE '%_@_%'),
        CONSTRAINT CK_User_FailedLoginCount CHECK (FailedLoginCount >= 0)
      );`,
    );
    await addTenantRls(qi, 'dbo.User');

    await createTable(
      qi,
      'dbo.Role',
      `CREATE TABLE dbo.Role (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(50) NOT NULL,
        IsSystem BIT NOT NULL CONSTRAINT DF_Role_IsSystem DEFAULT 0,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Role_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Role_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Role PRIMARY KEY (Id),
        CONSTRAINT UQ_Role_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT UQ_Role_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT FK_Role_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id)
      );`,
    );
    await addTenantRls(qi, 'dbo.Role');

    await createTable(
      qi,
      'dbo.RolePermission',
      `CREATE TABLE dbo.RolePermission (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        RoleId INT NOT NULL,
        Module VARCHAR(30) NOT NULL,
        CanRead BIT NOT NULL CONSTRAINT DF_RolePermission_CanRead DEFAULT 0,
        CanEdit BIT NOT NULL CONSTRAINT DF_RolePermission_CanEdit DEFAULT 0,
        CanDelete BIT NOT NULL CONSTRAINT DF_RolePermission_CanDelete DEFAULT 0,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_RolePermission_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_RolePermission_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        CONSTRAINT PK_RolePermission PRIMARY KEY (Id),
        CONSTRAINT UQ_RolePermission_TenantId_RoleId_Module UNIQUE (TenantId, RoleId, Module),
        CONSTRAINT FK_RolePermission_Role FOREIGN KEY (TenantId, RoleId) REFERENCES dbo.Role (TenantId, Id),
        CONSTRAINT CK_RolePermission_Module CHECK (Module IN ('Dashboard', 'Users', 'Roles', 'Masters', 'Cinemas', 'Screens', 'Movies', 'Schedules', 'Pricing', 'Tax', 'Vouchers', 'Bookings', 'Refunds', 'Customers', 'Inventory', 'Purchasing', 'Reports', 'Partners', 'Settings'))
      );`,
    );
    await addTenantRls(qi, 'dbo.RolePermission');

    await createTable(
      qi,
      'dbo.UserRole',
      `CREATE TABLE dbo.UserRole (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        UserId INT NOT NULL,
        RoleId INT NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_UserRole_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_UserRole PRIMARY KEY (Id),
        CONSTRAINT UQ_UserRole_TenantId_UserId_RoleId UNIQUE (TenantId, UserId, RoleId),
        CONSTRAINT FK_UserRole_User FOREIGN KEY (TenantId, UserId) REFERENCES dbo.[User] (TenantId, Id),
        CONSTRAINT FK_UserRole_Role FOREIGN KEY (TenantId, RoleId) REFERENCES dbo.Role (TenantId, Id)
      );`,
    );
    await createIndex(
      qi,
      'dbo.UserRole',
      'IX_UserRole_TenantId_RoleId',
      'CREATE INDEX IX_UserRole_TenantId_RoleId ON dbo.UserRole (TenantId, RoleId);',
    );
    await addTenantRls(qi, 'dbo.UserRole');

    await createTable(
      qi,
      'dbo.RefreshToken',
      `CREATE TABLE dbo.RefreshToken (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NULL,
        UserId INT NOT NULL,
        TokenHash CHAR(64) NOT NULL,
        FamilyId UNIQUEIDENTIFIER NOT NULL,
        ExpiresAtUtc DATETIME2(3) NOT NULL,
        RevokedAtUtc DATETIME2(3) NULL,
        RevokedReason VARCHAR(20) NULL,
        ReplacedById BIGINT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_RefreshToken_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_RefreshToken PRIMARY KEY (Id),
        CONSTRAINT UQ_RefreshToken_TokenHash UNIQUE (TokenHash),
        CONSTRAINT FK_RefreshToken_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_RefreshToken_User FOREIGN KEY (UserId) REFERENCES dbo.[User] (Id),
        CONSTRAINT FK_RefreshToken_TenantUser FOREIGN KEY (TenantId, UserId) REFERENCES dbo.[User] (TenantId, Id),
        CONSTRAINT FK_RefreshToken_ReplacedBy FOREIGN KEY (ReplacedById) REFERENCES dbo.RefreshToken (Id),
        CONSTRAINT CK_RefreshToken_RevokedReason CHECK (RevokedReason IS NULL OR RevokedReason IN ('ROTATED', 'REUSE', 'LOGOUT', 'PASSWORD_RESET', 'ADMIN')),
        CONSTRAINT CK_RefreshToken_Revoked CHECK ((RevokedAtUtc IS NULL AND RevokedReason IS NULL) OR (RevokedAtUtc IS NOT NULL AND RevokedReason IS NOT NULL)),
        CONSTRAINT CK_RefreshToken_Expiry CHECK (ExpiresAtUtc > CreatedAtUtc)
      );`,
    );
    await createIndex(
      qi,
      'dbo.RefreshToken',
      'IX_RefreshToken_TenantId_UserId',
      'CREATE INDEX IX_RefreshToken_TenantId_UserId ON dbo.RefreshToken (TenantId, UserId);',
    );
    await createIndex(
      qi,
      'dbo.RefreshToken',
      'IX_RefreshToken_UserId',
      'CREATE INDEX IX_RefreshToken_UserId ON dbo.RefreshToken (UserId);',
    );
    await createIndex(
      qi,
      'dbo.RefreshToken',
      'IX_RefreshToken_FamilyId',
      'CREATE INDEX IX_RefreshToken_FamilyId ON dbo.RefreshToken (FamilyId);',
    );
    await createIndex(
      qi,
      'dbo.RefreshToken',
      'IX_RefreshToken_ReplacedById',
      'CREATE INDEX IX_RefreshToken_ReplacedById ON dbo.RefreshToken (ReplacedById) WHERE ReplacedById IS NOT NULL;',
    );
    await addTenantRls(qi, 'dbo.RefreshToken');

    await createTable(
      qi,
      'dbo.PasswordResetToken',
      `CREATE TABLE dbo.PasswordResetToken (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NULL,
        UserId INT NOT NULL,
        TokenHash CHAR(64) NOT NULL,
        ExpiresAtUtc DATETIME2(3) NOT NULL,
        UsedAtUtc DATETIME2(3) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_PasswordResetToken_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_PasswordResetToken PRIMARY KEY (Id),
        CONSTRAINT UQ_PasswordResetToken_TokenHash UNIQUE (TokenHash),
        CONSTRAINT FK_PasswordResetToken_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_PasswordResetToken_User FOREIGN KEY (UserId) REFERENCES dbo.[User] (Id),
        CONSTRAINT FK_PasswordResetToken_TenantUser FOREIGN KEY (TenantId, UserId) REFERENCES dbo.[User] (TenantId, Id),
        CONSTRAINT CK_PasswordResetToken_Expiry CHECK (ExpiresAtUtc > CreatedAtUtc)
      );`,
    );
    await createIndex(
      qi,
      'dbo.PasswordResetToken',
      'IX_PasswordResetToken_TenantId_UserId',
      'CREATE INDEX IX_PasswordResetToken_TenantId_UserId ON dbo.PasswordResetToken (TenantId, UserId);',
    );
    await createIndex(
      qi,
      'dbo.PasswordResetToken',
      'IX_PasswordResetToken_UserId',
      'CREATE INDEX IX_PasswordResetToken_UserId ON dbo.PasswordResetToken (UserId);',
    );
    await addTenantRls(qi, 'dbo.PasswordResetToken');

    await createTable(
      qi,
      'dbo.AuditLog',
      `CREATE TABLE dbo.AuditLog (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NULL,
        UserId INT NULL,
        Action VARCHAR(50) NOT NULL,
        Entity VARCHAR(50) NOT NULL,
        EntityId VARCHAR(64) NULL,
        BeforeJson NVARCHAR(MAX) NULL,
        AfterJson NVARCHAR(MAX) NULL,
        Ip VARCHAR(45) NULL,
        RequestId VARCHAR(64) NULL,
        AtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_AuditLog_AtUtc DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_AuditLog PRIMARY KEY (Id),
        CONSTRAINT FK_AuditLog_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id)
      );`,
    );
    await createIndex(
      qi,
      'dbo.AuditLog',
      'IX_AuditLog_TenantId_AtUtc',
      'CREATE INDEX IX_AuditLog_TenantId_AtUtc ON dbo.AuditLog (TenantId, AtUtc DESC);',
    );
    await createIndex(
      qi,
      'dbo.AuditLog',
      'IX_AuditLog_TenantId_Entity_EntityId',
      'CREATE INDEX IX_AuditLog_TenantId_Entity_EntityId ON dbo.AuditLog (TenantId, Entity, EntityId);',
    );
    await addTenantRls(qi, 'dbo.AuditLog');
  },

  async down(queryInterface) {
    await dropTablesIfEmpty(queryInterface, [
      'dbo.AuditLog',
      'dbo.PasswordResetToken',
      'dbo.RefreshToken',
      'dbo.UserRole',
      'dbo.RolePermission',
      'dbo.Role',
      'dbo.User',
    ]);
  },
};
