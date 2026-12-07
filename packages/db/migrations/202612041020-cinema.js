'use strict';
// Cinema (docs/database.md → Cinema & screens; mockups Cinema-Opening-Masters, V1_CinemaOpeningMaster),
// its weekly operating hours, and UserCinema (staff restricted to cinemas, D17). Every tenant
// reference is a composite (TenantId, XId) FK so a cinema can never point at another tenant's
// company, brand or master, and every table joins sec.TenantPolicy here.
const { createTable, createIndex, addTenantRls, dropTablesIfEmpty } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTable(
      qi,
      'dbo.Cinema',
      `CREATE TABLE dbo.Cinema (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CompanyId INT NOT NULL,
        BrandId INT NULL,
        Code VARCHAR(20) NOT NULL,
        ErpCode VARCHAR(50) NULL,
        Name NVARCHAR(150) NOT NULL,
        DisplayName NVARCHAR(150) NULL,
        CinemaTypeId INT NULL,
        CinemaTierId INT NULL,
        AreaId INT NULL,
        RegionId INT NULL,
        TerritoryId INT NULL,
        StateId INT NOT NULL,
        CityId INT NOT NULL,
        AddressLine1 NVARCHAR(250) NOT NULL,
        AddressLine2 NVARCHAR(250) NULL,
        Landmark NVARCHAR(150) NULL,
        Pincode CHAR(6) NULL,
        Latitude DECIMAL(10,7) NULL,
        Longitude DECIMAL(10,7) NULL,
        TimeZoneId INT NOT NULL,
        CurrencyId INT NULL,
        BusinessDayStartHour TINYINT NOT NULL CONSTRAINT DF_Cinema_BusinessDayStartHour DEFAULT 6,
        GstinOverride CHAR(15) NULL,
        FssaiNumber CHAR(14) NULL,
        FssaiExpiresOn DATE NULL,
        Phone VARCHAR(20) NULL,
        AlternatePhone VARCHAR(20) NULL,
        Email NVARCHAR(254) NULL,
        Website VARCHAR(300) NULL,
        Remarks NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Cinema_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Cinema_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Cinema_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Cinema PRIMARY KEY (Id),
        CONSTRAINT UQ_Cinema_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Cinema_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_Cinema_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_Cinema_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_Cinema_Company FOREIGN KEY (TenantId, CompanyId) REFERENCES dbo.Company (TenantId, Id),
        CONSTRAINT FK_Cinema_Brand FOREIGN KEY (TenantId, CompanyId, BrandId) REFERENCES dbo.Brand (TenantId, CompanyId, Id),
        CONSTRAINT FK_Cinema_CinemaType FOREIGN KEY (TenantId, CinemaTypeId) REFERENCES dbo.CinemaType (TenantId, Id),
        CONSTRAINT FK_Cinema_CinemaTier FOREIGN KEY (TenantId, CinemaTierId) REFERENCES dbo.CinemaTier (TenantId, Id),
        CONSTRAINT FK_Cinema_Area FOREIGN KEY (TenantId, AreaId) REFERENCES dbo.Area (TenantId, Id),
        CONSTRAINT FK_Cinema_Region FOREIGN KEY (TenantId, RegionId) REFERENCES dbo.Region (TenantId, Id),
        CONSTRAINT FK_Cinema_Territory FOREIGN KEY (TenantId, TerritoryId) REFERENCES dbo.Territory (TenantId, Id),
        CONSTRAINT FK_Cinema_State FOREIGN KEY (StateId) REFERENCES dbo.State (Id),
        CONSTRAINT FK_Cinema_City FOREIGN KEY (CityId) REFERENCES dbo.City (Id),
        CONSTRAINT FK_Cinema_TimeZone FOREIGN KEY (TimeZoneId) REFERENCES dbo.TimeZone (Id),
        CONSTRAINT FK_Cinema_Currency FOREIGN KEY (CurrencyId) REFERENCES dbo.Currency (Id),
        CONSTRAINT CK_Cinema_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1),
        CONSTRAINT CK_Cinema_BusinessDayStartHour CHECK (BusinessDayStartHour BETWEEN 0 AND 23),
        CONSTRAINT CK_Cinema_Latitude CHECK (Latitude IS NULL OR Latitude BETWEEN -90 AND 90),
        CONSTRAINT CK_Cinema_Longitude CHECK (Longitude IS NULL OR Longitude BETWEEN -180 AND 180),
        CONSTRAINT CK_Cinema_LatLong CHECK ((Latitude IS NULL AND Longitude IS NULL) OR (Latitude IS NOT NULL AND Longitude IS NOT NULL)),
        CONSTRAINT CK_Cinema_Pincode CHECK (Pincode IS NULL OR Pincode LIKE '[1-9][0-9][0-9][0-9][0-9][0-9]' COLLATE Latin1_General_BIN2),
        CONSTRAINT CK_Cinema_FssaiNumber CHECK (FssaiNumber IS NULL OR FssaiNumber LIKE '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]' COLLATE Latin1_General_BIN2),
        CONSTRAINT CK_Cinema_GstinOverride CHECK (GstinOverride IS NULL OR GstinOverride LIKE '[0-9][0-9][A-Z][A-Z][A-Z][A-Z][A-Z][0-9][0-9][0-9][0-9][A-Z][1-9A-Z]Z[0-9A-Z]' COLLATE Latin1_General_BIN2)
      );`,
    );
    await createIndex(
      qi,
      'dbo.Cinema',
      'UQ_Cinema_TenantId_ErpCode',
      'CREATE UNIQUE INDEX UQ_Cinema_TenantId_ErpCode ON dbo.Cinema (TenantId, ErpCode) WHERE ErpCode IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.Cinema',
      'IX_Cinema_TenantId_CityId',
      'CREATE INDEX IX_Cinema_TenantId_CityId ON dbo.Cinema (TenantId, CityId) INCLUDE (IsActive);',
    );
    // FK support (in-use checks before deactivating a master); filtered, most are optional.
    await createIndex(
      qi,
      'dbo.Cinema',
      'IX_Cinema_TenantId_CompanyId',
      'CREATE INDEX IX_Cinema_TenantId_CompanyId ON dbo.Cinema (TenantId, CompanyId);',
    );
    await createIndex(
      qi,
      'dbo.Cinema',
      'IX_Cinema_TenantId_BrandId',
      'CREATE INDEX IX_Cinema_TenantId_BrandId ON dbo.Cinema (TenantId, BrandId) WHERE BrandId IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.Cinema',
      'IX_Cinema_TenantId_CinemaTypeId',
      'CREATE INDEX IX_Cinema_TenantId_CinemaTypeId ON dbo.Cinema (TenantId, CinemaTypeId) WHERE CinemaTypeId IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.Cinema',
      'IX_Cinema_TenantId_CinemaTierId',
      'CREATE INDEX IX_Cinema_TenantId_CinemaTierId ON dbo.Cinema (TenantId, CinemaTierId) WHERE CinemaTierId IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.Cinema',
      'IX_Cinema_TenantId_AreaId',
      'CREATE INDEX IX_Cinema_TenantId_AreaId ON dbo.Cinema (TenantId, AreaId) WHERE AreaId IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.Cinema',
      'IX_Cinema_TenantId_RegionId',
      'CREATE INDEX IX_Cinema_TenantId_RegionId ON dbo.Cinema (TenantId, RegionId) WHERE RegionId IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.Cinema',
      'IX_Cinema_TenantId_TerritoryId',
      'CREATE INDEX IX_Cinema_TenantId_TerritoryId ON dbo.Cinema (TenantId, TerritoryId) WHERE TerritoryId IS NOT NULL;',
    );
    await addTenantRls(qi, 'dbo.Cinema');

    // One row per ISO weekday (1 = Monday … 7 = Sunday). ClosesAt ≤ OpensAt means the cinema
    // closes after midnight (next calendar day). IsClosed days carry no times.
    await createTable(
      qi,
      'dbo.CinemaOperatingHours',
      `CREATE TABLE dbo.CinemaOperatingHours (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CinemaId INT NOT NULL,
        DayOfWeek TINYINT NOT NULL,
        IsClosed BIT NOT NULL CONSTRAINT DF_CinemaOperatingHours_IsClosed DEFAULT 0,
        OpensAt TIME(0) NULL,
        ClosesAt TIME(0) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaOperatingHours_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaOperatingHours_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        CONSTRAINT PK_CinemaOperatingHours PRIMARY KEY (Id),
        CONSTRAINT UQ_CinemaOperatingHours_TenantId_CinemaId_DayOfWeek UNIQUE (TenantId, CinemaId, DayOfWeek),
        CONSTRAINT FK_CinemaOperatingHours_Cinema FOREIGN KEY (TenantId, CinemaId) REFERENCES dbo.Cinema (TenantId, Id),
        CONSTRAINT CK_CinemaOperatingHours_DayOfWeek CHECK (DayOfWeek BETWEEN 1 AND 7),
        CONSTRAINT CK_CinemaOperatingHours_IsClosed_OpensAt_ClosesAt CHECK (
          (IsClosed = 1 AND OpensAt IS NULL AND ClosesAt IS NULL)
          OR (IsClosed = 0 AND OpensAt IS NOT NULL AND ClosesAt IS NOT NULL AND OpensAt <> ClosesAt)
        )
      );`,
    );
    await addTenantRls(qi, 'dbo.CinemaOperatingHours');

    await createTable(
      qi,
      'dbo.UserCinema',
      `CREATE TABLE dbo.UserCinema (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        UserId INT NOT NULL,
        CinemaId INT NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_UserCinema_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_UserCinema PRIMARY KEY (Id),
        CONSTRAINT UQ_UserCinema_TenantId_UserId_CinemaId UNIQUE (TenantId, UserId, CinemaId),
        CONSTRAINT FK_UserCinema_User FOREIGN KEY (TenantId, UserId) REFERENCES dbo.[User] (TenantId, Id),
        CONSTRAINT FK_UserCinema_Cinema FOREIGN KEY (TenantId, CinemaId) REFERENCES dbo.Cinema (TenantId, Id)
      );`,
    );
    await createIndex(
      qi,
      'dbo.UserCinema',
      'IX_UserCinema_TenantId_CinemaId',
      'CREATE INDEX IX_UserCinema_TenantId_CinemaId ON dbo.UserCinema (TenantId, CinemaId);',
    );
    await addTenantRls(qi, 'dbo.UserCinema');
  },

  async down(queryInterface) {
    await dropTablesIfEmpty(queryInterface, ['dbo.UserCinema', 'dbo.CinemaOperatingHours', 'dbo.Cinema']);
  },
};
