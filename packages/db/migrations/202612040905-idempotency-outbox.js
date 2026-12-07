'use strict';
// IdempotencyKey (D14: unique per tenant + principal + scope + key) and EmailOutbox (D18).
// IX_IdempotencyKey_ExpiresAtUtc and IX_EmailOutbox_NextAttemptAtUtc deliberately do not lead with
// TenantId: they serve cross-tenant background jobs (purge, send) that run under Bypass.
const { createTable, createIndex, addTenantRls, dropTablesIfEmpty } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTable(
      qi,
      'dbo.IdempotencyKey',
      `CREATE TABLE dbo.IdempotencyKey (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        PrincipalKey VARCHAR(40) NOT NULL,
        Scope VARCHAR(150) NOT NULL,
        [Key] VARCHAR(64) NOT NULL,
        RequestHash CHAR(64) NOT NULL,
        Status VARCHAR(20) NOT NULL,
        ResponseCode SMALLINT NULL,
        ResponseBody NVARCHAR(MAX) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_IdempotencyKey_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        ExpiresAtUtc DATETIME2(3) NOT NULL,
        CONSTRAINT PK_IdempotencyKey PRIMARY KEY (Id),
        CONSTRAINT UQ_IdempotencyKey_TenantId_PrincipalKey_Scope_Key UNIQUE (TenantId, PrincipalKey, Scope, [Key]),
        CONSTRAINT FK_IdempotencyKey_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_IdempotencyKey_Status CHECK (Status IN ('IN_PROGRESS', 'DONE')),
        CONSTRAINT CK_IdempotencyKey_Done CHECK (Status = 'IN_PROGRESS' OR ResponseCode IS NOT NULL),
        CONSTRAINT CK_IdempotencyKey_PrincipalKey CHECK (PrincipalKey LIKE 'staff:%' OR PrincipalKey LIKE 'customer:%' OR PrincipalKey LIKE 'partner:%')
      );`,
    );
    await createIndex(
      qi,
      'dbo.IdempotencyKey',
      'IX_IdempotencyKey_ExpiresAtUtc',
      'CREATE INDEX IX_IdempotencyKey_ExpiresAtUtc ON dbo.IdempotencyKey (ExpiresAtUtc);',
    );
    await addTenantRls(qi, 'dbo.IdempotencyKey');

    await createTable(
      qi,
      'dbo.EmailOutbox',
      `CREATE TABLE dbo.EmailOutbox (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NULL,
        [To] NVARCHAR(254) NOT NULL,
        TemplateKey VARCHAR(50) NOT NULL,
        PayloadJson NVARCHAR(MAX) NOT NULL,
        Status VARCHAR(20) NOT NULL CONSTRAINT DF_EmailOutbox_Status DEFAULT 'PENDING',
        Attempts INT NOT NULL CONSTRAINT DF_EmailOutbox_Attempts DEFAULT 0,
        NextAttemptAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_EmailOutbox_NextAttemptAtUtc DEFAULT SYSUTCDATETIME(),
        LastError NVARCHAR(1000) NULL,
        SentAtUtc DATETIME2(3) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_EmailOutbox_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_EmailOutbox_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_EmailOutbox PRIMARY KEY (Id),
        CONSTRAINT FK_EmailOutbox_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_EmailOutbox_Status CHECK (Status IN ('PENDING', 'SENT', 'FAILED')),
        CONSTRAINT CK_EmailOutbox_Attempts CHECK (Attempts >= 0),
        CONSTRAINT CK_EmailOutbox_PayloadJson CHECK (ISJSON(PayloadJson) = 1)
      );`,
    );
    await createIndex(
      qi,
      'dbo.EmailOutbox',
      'IX_EmailOutbox_NextAttemptAtUtc',
      "CREATE INDEX IX_EmailOutbox_NextAttemptAtUtc ON dbo.EmailOutbox (NextAttemptAtUtc) WHERE Status = 'PENDING';",
    );
    await createIndex(
      qi,
      'dbo.EmailOutbox',
      'IX_EmailOutbox_TenantId_CreatedAtUtc',
      'CREATE INDEX IX_EmailOutbox_TenantId_CreatedAtUtc ON dbo.EmailOutbox (TenantId, CreatedAtUtc DESC);',
    );
    await addTenantRls(qi, 'dbo.EmailOutbox');
  },

  async down(queryInterface) {
    await dropTablesIfEmpty(queryInterface, ['dbo.EmailOutbox', 'dbo.IdempotencyKey']);
  },
};
