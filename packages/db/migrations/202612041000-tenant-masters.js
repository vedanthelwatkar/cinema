'use strict';
// Tenant masters on the generic master pattern (docs/backoffice.md → Masters): Area, Region,
// Territory, FilmTerritory (+ FilmTerritoryState mapping), CinemaType, CinemaTier, PaymentMode,
// SeatCategory, SalesChannel. Standard master columns (IsActive, audit columns, RowVersion);
// Code and Name unique per tenant (D34); UQ (TenantId, Id) so children can reference them
// through a composite FK. Every table joins sec.TenantPolicy here.
// SalesChannel rows WEB/APP/POS/BMS/DISTRICT are seeded per tenant at tenant creation with
// IsSystem = 1 (platform.service), not here: a migration has no tenant to seed for.
const { createTable, createIndex, addTenantRls, dropTablesIfEmpty } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTable(
      qi,
      'dbo.Area',
      `CREATE TABLE dbo.Area (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        CityId INT NULL,
        Pincode CHAR(6) NULL,
        Description NVARCHAR(300) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Area_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Area_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Area_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Area PRIMARY KEY (Id),
        CONSTRAINT UQ_Area_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Area_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_Area_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_Area_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_Area_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1),
        CONSTRAINT FK_Area_City FOREIGN KEY (CityId) REFERENCES dbo.City (Id),
        CONSTRAINT CK_Area_Pincode CHECK (Pincode IS NULL OR Pincode LIKE '[1-9][0-9][0-9][0-9][0-9][0-9]' COLLATE Latin1_General_BIN2)
      );`,
    );
    await createIndex(
      qi,
      'dbo.Area',
      'IX_Area_TenantId_CityId',
      'CREATE INDEX IX_Area_TenantId_CityId ON dbo.Area (TenantId, CityId);',
    );
    await createIndex(qi, 'dbo.Area', 'IX_Area_CityId', 'CREATE INDEX IX_Area_CityId ON dbo.Area (CityId);');
    await addTenantRls(qi, 'dbo.Area');

    await createTable(
      qi,
      'dbo.Region',
      `CREATE TABLE dbo.Region (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Description NVARCHAR(300) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Region_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Region_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Region_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Region PRIMARY KEY (Id),
        CONSTRAINT UQ_Region_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Region_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_Region_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_Region_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_Region_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1)
      );`,
    );
    await addTenantRls(qi, 'dbo.Region');

    await createTable(
      qi,
      'dbo.Territory',
      `CREATE TABLE dbo.Territory (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        StateId INT NULL,
        Description NVARCHAR(300) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Territory_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Territory_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Territory_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Territory PRIMARY KEY (Id),
        CONSTRAINT UQ_Territory_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Territory_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_Territory_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_Territory_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_Territory_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1),
        CONSTRAINT FK_Territory_State FOREIGN KEY (StateId) REFERENCES dbo.State (Id)
      );`,
    );
    await createIndex(
      qi,
      'dbo.Territory',
      'IX_Territory_TenantId_StateId',
      'CREATE INDEX IX_Territory_TenantId_StateId ON dbo.Territory (TenantId, StateId);',
    );
    await createIndex(
      qi,
      'dbo.Territory',
      'IX_Territory_StateId',
      'CREATE INDEX IX_Territory_StateId ON dbo.Territory (StateId);',
    );
    await addTenantRls(qi, 'dbo.Territory');

    await createTable(
      qi,
      'dbo.FilmTerritory',
      `CREATE TABLE dbo.FilmTerritory (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Description NVARCHAR(300) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_FilmTerritory_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_FilmTerritory_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_FilmTerritory_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_FilmTerritory PRIMARY KEY (Id),
        CONSTRAINT UQ_FilmTerritory_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_FilmTerritory_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_FilmTerritory_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_FilmTerritory_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_FilmTerritory_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1)
      );`,
    );
    await addTenantRls(qi, 'dbo.FilmTerritory');

    await createTable(
      qi,
      'dbo.FilmTerritoryState',
      `CREATE TABLE dbo.FilmTerritoryState (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        FilmTerritoryId INT NOT NULL,
        StateId INT NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_FilmTerritoryState_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_FilmTerritoryState PRIMARY KEY (Id),
        CONSTRAINT UQ_FilmTerritoryState_TenantId_FilmTerritoryId_StateId UNIQUE (TenantId, FilmTerritoryId, StateId),
        CONSTRAINT FK_FilmTerritoryState_FilmTerritory FOREIGN KEY (TenantId, FilmTerritoryId) REFERENCES dbo.FilmTerritory (TenantId, Id),
        CONSTRAINT FK_FilmTerritoryState_State FOREIGN KEY (StateId) REFERENCES dbo.State (Id)
      );`,
    );
    await createIndex(
      qi,
      'dbo.FilmTerritoryState',
      'IX_FilmTerritoryState_StateId',
      'CREATE INDEX IX_FilmTerritoryState_StateId ON dbo.FilmTerritoryState (StateId);',
    );
    await addTenantRls(qi, 'dbo.FilmTerritoryState');

    await createTable(
      qi,
      'dbo.CinemaType',
      `CREATE TABLE dbo.CinemaType (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Description NVARCHAR(300) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_CinemaType_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaType_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaType_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_CinemaType PRIMARY KEY (Id),
        CONSTRAINT UQ_CinemaType_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_CinemaType_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_CinemaType_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_CinemaType_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_CinemaType_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1)
      );`,
    );
    await addTenantRls(qi, 'dbo.CinemaType');

    await createTable(
      qi,
      'dbo.CinemaTier',
      `CREATE TABLE dbo.CinemaTier (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Description NVARCHAR(300) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_CinemaTier_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaTier_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaTier_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_CinemaTier PRIMARY KEY (Id),
        CONSTRAINT UQ_CinemaTier_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_CinemaTier_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_CinemaTier_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_CinemaTier_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_CinemaTier_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1)
      );`,
    );
    await addTenantRls(qi, 'dbo.CinemaTier');

    await createTable(
      qi,
      'dbo.PaymentMode',
      `CREATE TABLE dbo.PaymentMode (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        ModeType VARCHAR(10) NOT NULL,
        RequiresGateway BIT NOT NULL CONSTRAINT DF_PaymentMode_RequiresGateway DEFAULT 0,
        Description NVARCHAR(300) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_PaymentMode_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_PaymentMode_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_PaymentMode_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_PaymentMode PRIMARY KEY (Id),
        CONSTRAINT UQ_PaymentMode_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_PaymentMode_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_PaymentMode_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_PaymentMode_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_PaymentMode_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1),
        CONSTRAINT CK_PaymentMode_ModeType CHECK (ModeType IN ('ONLINE', 'OFFLINE'))
      );`,
    );
    await addTenantRls(qi, 'dbo.PaymentMode');

    await createTable(
      qi,
      'dbo.SeatCategory',
      `CREATE TABLE dbo.SeatCategory (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(50) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_SeatCategory_SortOrder DEFAULT 0,
        ColorHex CHAR(7) NOT NULL,
        Description NVARCHAR(300) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_SeatCategory_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_SeatCategory_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_SeatCategory_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_SeatCategory PRIMARY KEY (Id),
        CONSTRAINT UQ_SeatCategory_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_SeatCategory_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_SeatCategory_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_SeatCategory_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_SeatCategory_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1),
        CONSTRAINT CK_SeatCategory_SortOrder CHECK (SortOrder >= 0),
        CONSTRAINT CK_SeatCategory_ColorHex CHECK (ColorHex LIKE '#[0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F]' COLLATE Latin1_General_BIN2)
      );`,
    );
    await createIndex(
      qi,
      'dbo.SeatCategory',
      'IX_SeatCategory_TenantId_SortOrder',
      'CREATE INDEX IX_SeatCategory_TenantId_SortOrder ON dbo.SeatCategory (TenantId, SortOrder);',
    );
    await addTenantRls(qi, 'dbo.SeatCategory');

    await createTable(
      qi,
      'dbo.SalesChannel',
      `CREATE TABLE dbo.SalesChannel (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        ChannelType VARCHAR(10) NOT NULL,
        IsSystem BIT NOT NULL CONSTRAINT DF_SalesChannel_IsSystem DEFAULT 0,
        Description NVARCHAR(300) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_SalesChannel_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_SalesChannel_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_SalesChannel_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_SalesChannel PRIMARY KEY (Id),
        CONSTRAINT UQ_SalesChannel_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_SalesChannel_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_SalesChannel_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_SalesChannel_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_SalesChannel_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1),
        CONSTRAINT CK_SalesChannel_ChannelType CHECK (ChannelType IN ('ONLINE', 'OFFLINE'))
      );`,
    );
    await addTenantRls(qi, 'dbo.SalesChannel');
  },

  async down(queryInterface) {
    await dropTablesIfEmpty(queryInterface, [
      'dbo.SalesChannel',
      'dbo.SeatCategory',
      'dbo.PaymentMode',
      'dbo.CinemaTier',
      'dbo.CinemaType',
      'dbo.FilmTerritoryState',
      'dbo.FilmTerritory',
      'dbo.Territory',
      'dbo.Region',
      'dbo.Area',
    ]);
  },
};
