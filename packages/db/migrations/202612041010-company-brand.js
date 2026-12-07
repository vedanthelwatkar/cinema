'use strict';
// Company (legal entity) with its per-state GST registrations, contacts and documents, and Brand
// (docs/database.md → Location & organisation masters; mockups Company1/2, Brand1/2). Children
// reference Company through the composite (TenantId, CompanyId) FK so they can never point
// across tenants. Every table joins sec.TenantPolicy here. Document files are PDFs under
// UPLOAD_ROOT, served only through the authenticated download endpoint (never public).
const { createTable, createIndex, addTenantRls, dropTablesIfEmpty } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTable(
      qi,
      'dbo.Company',
      `CREATE TABLE dbo.Company (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(150) NOT NULL,
        ShortName NVARCHAR(50) NOT NULL,
        CompanyType VARCHAR(20) NOT NULL,
        Pan CHAR(10) NOT NULL,
        Cin VARCHAR(21) NULL,
        Tan CHAR(10) NULL,
        FssaiNumber CHAR(14) NULL,
        IncorporatedOn DATE NULL,
        LogoPath VARCHAR(200) NULL,
        CurrencyId INT NULL,
        TimeZoneId INT NULL,
        RegAddressLine1 NVARCHAR(200) NULL,
        RegAddressLine2 NVARCHAR(200) NULL,
        RegStateId INT NULL,
        RegCityId INT NULL,
        RegPincode CHAR(6) NULL,
        CommSameAsRegistered BIT NOT NULL CONSTRAINT DF_Company_CommSameAsRegistered DEFAULT 1,
        CommAddressLine1 NVARCHAR(200) NULL,
        CommAddressLine2 NVARCHAR(200) NULL,
        CommStateId INT NULL,
        CommCityId INT NULL,
        CommPincode CHAR(6) NULL,
        BusinessGroup NVARCHAR(150) NULL,
        IndustryType NVARCHAR(100) NULL,
        YearEstablished SMALLINT NULL,
        EmployeeCount INT NULL,
        Website VARCHAR(300) NULL,
        PrimaryActivity NVARCHAR(200) NULL,
        Remarks NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Company_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Company_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Company_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Company PRIMARY KEY (Id),
        CONSTRAINT UQ_Company_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Company_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT UQ_Company_TenantId_Pan UNIQUE (TenantId, Pan),
        CONSTRAINT FK_Company_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_Company_Currency FOREIGN KEY (CurrencyId) REFERENCES dbo.Currency (Id),
        CONSTRAINT FK_Company_TimeZone FOREIGN KEY (TimeZoneId) REFERENCES dbo.TimeZone (Id),
        CONSTRAINT FK_Company_RegState FOREIGN KEY (RegStateId) REFERENCES dbo.State (Id),
        CONSTRAINT FK_Company_RegCity FOREIGN KEY (RegCityId) REFERENCES dbo.City (Id),
        CONSTRAINT FK_Company_CommState FOREIGN KEY (CommStateId) REFERENCES dbo.State (Id),
        CONSTRAINT FK_Company_CommCity FOREIGN KEY (CommCityId) REFERENCES dbo.City (Id),
        CONSTRAINT CK_Company_CompanyType CHECK (CompanyType IN ('PRIVATE_LIMITED', 'PUBLIC_LIMITED', 'LLP', 'PARTNERSHIP', 'PROPRIETORSHIP', 'OTHER')),
        CONSTRAINT CK_Company_Pan CHECK (Pan LIKE '[A-Z][A-Z][A-Z][A-Z][A-Z][0-9][0-9][0-9][0-9][A-Z]' COLLATE Latin1_General_BIN2),
        CONSTRAINT CK_Company_RegPincode CHECK (RegPincode IS NULL OR RegPincode LIKE '[1-9][0-9][0-9][0-9][0-9][0-9]' COLLATE Latin1_General_BIN2),
        CONSTRAINT CK_Company_CommPincode CHECK (CommPincode IS NULL OR CommPincode LIKE '[1-9][0-9][0-9][0-9][0-9][0-9]' COLLATE Latin1_General_BIN2),
        CONSTRAINT CK_Company_Tan CHECK (Tan IS NULL OR Tan LIKE '[A-Z][A-Z][A-Z][A-Z][0-9][0-9][0-9][0-9][0-9][A-Z]' COLLATE Latin1_General_BIN2),
        CONSTRAINT CK_Company_FssaiNumber CHECK (FssaiNumber IS NULL OR FssaiNumber LIKE '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]' COLLATE Latin1_General_BIN2),
        CONSTRAINT CK_Company_YearEstablished CHECK (YearEstablished IS NULL OR YearEstablished BETWEEN 1800 AND 2100),
        CONSTRAINT CK_Company_EmployeeCount CHECK (EmployeeCount IS NULL OR EmployeeCount >= 0)
      );`,
    );
    await createIndex(
      qi,
      'dbo.Company',
      'IX_Company_CurrencyId',
      'CREATE INDEX IX_Company_CurrencyId ON dbo.Company (CurrencyId);',
    );
    await createIndex(
      qi,
      'dbo.Company',
      'IX_Company_TimeZoneId',
      'CREATE INDEX IX_Company_TimeZoneId ON dbo.Company (TimeZoneId);',
    );
    await createIndex(
      qi,
      'dbo.Company',
      'IX_Company_RegStateId',
      'CREATE INDEX IX_Company_RegStateId ON dbo.Company (RegStateId);',
    );
    await createIndex(
      qi,
      'dbo.Company',
      'IX_Company_RegCityId',
      'CREATE INDEX IX_Company_RegCityId ON dbo.Company (RegCityId);',
    );
    await createIndex(
      qi,
      'dbo.Company',
      'IX_Company_CommStateId',
      'CREATE INDEX IX_Company_CommStateId ON dbo.Company (CommStateId);',
    );
    await createIndex(
      qi,
      'dbo.Company',
      'IX_Company_CommCityId',
      'CREATE INDEX IX_Company_CommCityId ON dbo.Company (CommCityId);',
    );
    await addTenantRls(qi, 'dbo.Company');

    await createTable(
      qi,
      'dbo.CompanyGst',
      `CREATE TABLE dbo.CompanyGst (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CompanyId INT NOT NULL,
        StateId INT NOT NULL,
        Gstin CHAR(15) NOT NULL,
        RegistrationType VARCHAR(20) NOT NULL,
        RegisteredOn DATE NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_CompanyGst_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CompanyGst_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CompanyGst_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        CONSTRAINT PK_CompanyGst PRIMARY KEY (Id),
        CONSTRAINT UQ_CompanyGst_TenantId_CompanyId_StateId UNIQUE (TenantId, CompanyId, StateId),
        CONSTRAINT UQ_CompanyGst_TenantId_Gstin UNIQUE (TenantId, Gstin),
        CONSTRAINT FK_CompanyGst_Company FOREIGN KEY (TenantId, CompanyId) REFERENCES dbo.Company (TenantId, Id),
        CONSTRAINT FK_CompanyGst_State FOREIGN KEY (StateId) REFERENCES dbo.State (Id),
        CONSTRAINT CK_CompanyGst_RegistrationType CHECK (RegistrationType IN ('REGULAR', 'COMPOSITION', 'SEZ', 'ISD', 'CASUAL')),
        CONSTRAINT CK_CompanyGst_Gstin CHECK (Gstin LIKE '[0-9][0-9][A-Z][A-Z][A-Z][A-Z][A-Z][0-9][0-9][0-9][0-9][A-Z][1-9A-Z]Z[0-9A-Z]' COLLATE Latin1_General_BIN2)
      );`,
    );
    await createIndex(
      qi,
      'dbo.CompanyGst',
      'IX_CompanyGst_StateId',
      'CREATE INDEX IX_CompanyGst_StateId ON dbo.CompanyGst (StateId);',
    );
    await addTenantRls(qi, 'dbo.CompanyGst');

    await createTable(
      qi,
      'dbo.CompanyContact',
      `CREATE TABLE dbo.CompanyContact (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CompanyId INT NOT NULL,
        Name NVARCHAR(150) NOT NULL,
        Designation NVARCHAR(100) NULL,
        Email NVARCHAR(254) NULL,
        Phone VARCHAR(20) NULL,
        Mobile VARCHAR(20) NULL,
        IsPrimary BIT NOT NULL CONSTRAINT DF_CompanyContact_IsPrimary DEFAULT 0,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CompanyContact_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CompanyContact_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        CONSTRAINT PK_CompanyContact PRIMARY KEY (Id),
        CONSTRAINT FK_CompanyContact_Company FOREIGN KEY (TenantId, CompanyId) REFERENCES dbo.Company (TenantId, Id)
      );`,
    );
    await createIndex(
      qi,
      'dbo.CompanyContact',
      'IX_CompanyContact_TenantId_CompanyId',
      'CREATE INDEX IX_CompanyContact_TenantId_CompanyId ON dbo.CompanyContact (TenantId, CompanyId);',
    );
    await createIndex(
      qi,
      'dbo.CompanyContact',
      'UQ_CompanyContact_TenantId_CompanyId_IsPrimary',
      'CREATE UNIQUE INDEX UQ_CompanyContact_TenantId_CompanyId_IsPrimary ON dbo.CompanyContact (TenantId, CompanyId) WHERE IsPrimary = 1;',
    );
    await addTenantRls(qi, 'dbo.CompanyContact');

    await createTable(
      qi,
      'dbo.CompanyDocument',
      `CREATE TABLE dbo.CompanyDocument (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CompanyId INT NOT NULL,
        DocumentType VARCHAR(30) NOT NULL,
        FilePath VARCHAR(200) NOT NULL,
        FileName NVARCHAR(150) NOT NULL,
        ExpiresOn DATE NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_CompanyDocument_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CompanyDocument_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CompanyDocument_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        CONSTRAINT PK_CompanyDocument PRIMARY KEY (Id),
        CONSTRAINT UQ_CompanyDocument_TenantId_FilePath UNIQUE (TenantId, FilePath),
        CONSTRAINT FK_CompanyDocument_Company FOREIGN KEY (TenantId, CompanyId) REFERENCES dbo.Company (TenantId, Id),
        CONSTRAINT CK_CompanyDocument_DocumentType CHECK (DocumentType IN ('INCORPORATION', 'PAN', 'TAN', 'GST', 'FSSAI', 'TRADE_LICENSE', 'BANK', 'PARTNERSHIP_DEED', 'OTHER'))
      );`,
    );
    await createIndex(
      qi,
      'dbo.CompanyDocument',
      'IX_CompanyDocument_TenantId_CompanyId',
      'CREATE INDEX IX_CompanyDocument_TenantId_CompanyId ON dbo.CompanyDocument (TenantId, CompanyId);',
    );
    await addTenantRls(qi, 'dbo.CompanyDocument');

    await createTable(
      qi,
      'dbo.Brand',
      `CREATE TABLE dbo.Brand (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CompanyId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        ShortName NVARCHAR(50) NULL,
        Code VARCHAR(20) NOT NULL,
        LogoPath VARCHAR(200) NULL,
        PrimaryColor CHAR(7) NULL,
        SecondaryColor CHAR(7) NULL,
        TextColor CHAR(7) NULL,
        TagLine NVARCHAR(150) NULL,
        Website VARCHAR(300) NULL,
        SupportEmail NVARCHAR(254) NULL,
        SupportPhone VARCHAR(20) NULL,
        Remarks NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Brand_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Brand_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Brand_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Brand PRIMARY KEY (Id),
        CONSTRAINT UQ_Brand_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Brand_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_Brand_TenantId_Name UNIQUE (TenantId, Name),
        -- Target of FK_Cinema_Brand (TenantId, CompanyId, BrandId): a cinema's brand belongs to its company.
        CONSTRAINT UQ_Brand_TenantId_CompanyId_Id UNIQUE (TenantId, CompanyId, Id),
        CONSTRAINT FK_Brand_Company FOREIGN KEY (TenantId, CompanyId) REFERENCES dbo.Company (TenantId, Id),
        CONSTRAINT CK_Brand_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1),
        CONSTRAINT CK_Brand_PrimaryColor CHECK (PrimaryColor IS NULL OR PrimaryColor LIKE '#[0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F]' COLLATE Latin1_General_BIN2),
        CONSTRAINT CK_Brand_SecondaryColor CHECK (SecondaryColor IS NULL OR SecondaryColor LIKE '#[0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F]' COLLATE Latin1_General_BIN2),
        CONSTRAINT CK_Brand_TextColor CHECK (TextColor IS NULL OR TextColor LIKE '#[0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F]' COLLATE Latin1_General_BIN2)
      );`,
    );
    await createIndex(
      qi,
      'dbo.Brand',
      'IX_Brand_TenantId_CompanyId',
      'CREATE INDEX IX_Brand_TenantId_CompanyId ON dbo.Brand (TenantId, CompanyId);',
    );
    await addTenantRls(qi, 'dbo.Brand');
  },

  async down(queryInterface) {
    await dropTablesIfEmpty(queryInterface, [
      'dbo.Brand',
      'dbo.CompanyDocument',
      'dbo.CompanyContact',
      'dbo.CompanyGst',
      'dbo.Company',
    ]);
  },
};
