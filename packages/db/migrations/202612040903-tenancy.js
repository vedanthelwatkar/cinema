'use strict';
// Tenant, TenantDomain, TenantSetting. All three are in sec.TenantPolicy; Tenant is filtered on Id.
const { createTable, createIndex, addTenantRls, dropTablesIfEmpty } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTable(
      qi,
      'dbo.Tenant',
      `CREATE TABLE dbo.Tenant (
        Id INT IDENTITY(1,1) NOT NULL,
        Code VARCHAR(30) NOT NULL,
        Name NVARCHAR(150) NOT NULL,
        Status VARCHAR(20) NOT NULL CONSTRAINT DF_Tenant_Status DEFAULT 'ACTIVE',
        LogoPath NVARCHAR(300) NULL,
        PrimaryColor CHAR(7) NULL,
        SecondaryColor CHAR(7) NULL,
        DefaultTimeZone VARCHAR(64) NOT NULL CONSTRAINT DF_Tenant_DefaultTimeZone DEFAULT 'Asia/Kolkata',
        SupportEmail NVARCHAR(254) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Tenant_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Tenant_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Tenant PRIMARY KEY (Id),
        CONSTRAINT UQ_Tenant_Code UNIQUE (Code),
        CONSTRAINT CK_Tenant_Status CHECK (Status IN ('ACTIVE', 'SUSPENDED')),
        CONSTRAINT CK_Tenant_Code CHECK (Code COLLATE Latin1_General_BIN2 NOT LIKE '%[^a-z0-9-]%' AND LEN(Code) >= 2),
        CONSTRAINT CK_Tenant_PrimaryColor CHECK (PrimaryColor IS NULL OR PrimaryColor LIKE '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]'),
        CONSTRAINT CK_Tenant_SecondaryColor CHECK (SecondaryColor IS NULL OR SecondaryColor LIKE '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]')
      );`,
    );
    await addTenantRls(qi, 'dbo.Tenant', 'Id');

    await createTable(
      qi,
      'dbo.TenantDomain',
      `CREATE TABLE dbo.TenantDomain (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Host VARCHAR(253) NOT NULL,
        IsPrimary BIT NOT NULL CONSTRAINT DF_TenantDomain_IsPrimary DEFAULT 0,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_TenantDomain_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_TenantDomain_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        CONSTRAINT PK_TenantDomain PRIMARY KEY (Id),
        CONSTRAINT UQ_TenantDomain_Host UNIQUE (Host),
        CONSTRAINT FK_TenantDomain_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_TenantDomain_Host CHECK (Host COLLATE Latin1_General_BIN2 NOT LIKE '%[^a-z0-9.-]%' AND LEN(Host) >= 3)
      );`,
    );
    await createIndex(
      qi,
      'dbo.TenantDomain',
      'IX_TenantDomain_TenantId',
      'CREATE INDEX IX_TenantDomain_TenantId ON dbo.TenantDomain (TenantId);',
    );
    await addTenantRls(qi, 'dbo.TenantDomain');

    await createTable(
      qi,
      'dbo.TenantSetting',
      `CREATE TABLE dbo.TenantSetting (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        [Key] VARCHAR(50) NOT NULL,
        Value NVARCHAR(500) NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_TenantSetting_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_TenantSetting_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_TenantSetting PRIMARY KEY (Id),
        CONSTRAINT UQ_TenantSetting_TenantId_Key UNIQUE (TenantId, [Key]),
        CONSTRAINT FK_TenantSetting_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id)
      );`,
    );
    await addTenantRls(qi, 'dbo.TenantSetting');
  },

  async down(queryInterface) {
    await dropTablesIfEmpty(queryInterface, ['dbo.TenantSetting', 'dbo.TenantDomain', 'dbo.Tenant']);
  },
};
