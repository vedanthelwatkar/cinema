'use strict';
// Global masters: no TenantId, not in RLS, managed by platform admins and seeded
// (seeders/202612040910-global-masters.js). Field lists follow docs/reference/mockups
// Country/State/City where they are global facts; tenant-owned defaults shown on those
// mockups (area, territory, cinema type/tier, tax structure, payment gateway) and the
// SEO description fields are left out — see docs/decisions.md D19.
const { createTable, createIndex, dropTablesIfEmpty } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTable(
      qi,
      'dbo.Currency',
      `CREATE TABLE dbo.Currency (
        Id INT IDENTITY(1,1) NOT NULL,
        Code CHAR(3) NOT NULL,
        Name NVARCHAR(60) NOT NULL,
        Symbol NVARCHAR(5) NOT NULL,
        MinorUnits TINYINT NOT NULL CONSTRAINT DF_Currency_MinorUnits DEFAULT 2,
        IsActive BIT NOT NULL CONSTRAINT DF_Currency_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Currency_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Currency_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Currency PRIMARY KEY (Id),
        CONSTRAINT UQ_Currency_Code UNIQUE (Code),
        CONSTRAINT CK_Currency_MinorUnits CHECK (MinorUnits BETWEEN 0 AND 4)
      );`,
    );

    await createTable(
      qi,
      'dbo.TimeZone',
      `CREATE TABLE dbo.TimeZone (
        Id INT IDENTITY(1,1) NOT NULL,
        IanaName VARCHAR(64) NOT NULL,
        DisplayName NVARCHAR(100) NOT NULL,
        UtcOffsetMinutes SMALLINT NOT NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_TimeZone_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_TimeZone_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_TimeZone_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_TimeZone PRIMARY KEY (Id),
        CONSTRAINT UQ_TimeZone_IanaName UNIQUE (IanaName),
        CONSTRAINT CK_TimeZone_UtcOffsetMinutes CHECK (UtcOffsetMinutes BETWEEN -840 AND 840)
      );`,
    );

    await createTable(
      qi,
      'dbo.Language',
      `CREATE TABLE dbo.Language (
        Id INT IDENTITY(1,1) NOT NULL,
        Code VARCHAR(10) NOT NULL,
        Name NVARCHAR(60) NOT NULL,
        NativeName NVARCHAR(60) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Language_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Language_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Language_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Language PRIMARY KEY (Id),
        CONSTRAINT UQ_Language_Code UNIQUE (Code)
      );`,
    );

    await createTable(
      qi,
      'dbo.Country',
      `CREATE TABLE dbo.Country (
        Id INT IDENTITY(1,1) NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Iso2 CHAR(2) NOT NULL,
        Iso3 CHAR(3) NOT NULL,
        PhoneCode VARCHAR(6) NOT NULL,
        Nationality NVARCHAR(60) NULL,
        CurrencyId INT NULL,
        TimeZoneId INT NULL,
        LanguageId INT NULL,
        DateFormat VARCHAR(20) NOT NULL CONSTRAINT DF_Country_DateFormat DEFAULT 'DD-MM-YYYY',
        TimeFormat VARCHAR(10) NOT NULL CONSTRAINT DF_Country_TimeFormat DEFAULT '24H',
        Remarks NVARCHAR(500) NULL,
        EffectiveFrom DATE NULL,
        EffectiveTo DATE NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Country_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Country_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Country_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Country PRIMARY KEY (Id),
        CONSTRAINT UQ_Country_Iso2 UNIQUE (Iso2),
        CONSTRAINT UQ_Country_Iso3 UNIQUE (Iso3),
        CONSTRAINT UQ_Country_Name UNIQUE (Name),
        CONSTRAINT FK_Country_Currency FOREIGN KEY (CurrencyId) REFERENCES dbo.Currency (Id),
        CONSTRAINT FK_Country_TimeZone FOREIGN KEY (TimeZoneId) REFERENCES dbo.TimeZone (Id),
        CONSTRAINT FK_Country_Language FOREIGN KEY (LanguageId) REFERENCES dbo.Language (Id),
        CONSTRAINT CK_Country_TimeFormat CHECK (TimeFormat IN ('12H', '24H')),
        CONSTRAINT CK_Country_EffectiveRange CHECK (EffectiveTo IS NULL OR EffectiveFrom IS NULL OR EffectiveTo >= EffectiveFrom)
      );`,
    );
    await createIndex(
      qi,
      'dbo.Country',
      'IX_Country_CurrencyId',
      'CREATE INDEX IX_Country_CurrencyId ON dbo.Country (CurrencyId);',
    );
    await createIndex(
      qi,
      'dbo.Country',
      'IX_Country_TimeZoneId',
      'CREATE INDEX IX_Country_TimeZoneId ON dbo.Country (TimeZoneId);',
    );
    await createIndex(
      qi,
      'dbo.Country',
      'IX_Country_LanguageId',
      'CREATE INDEX IX_Country_LanguageId ON dbo.Country (LanguageId);',
    );

    await createTable(
      qi,
      'dbo.State',
      `CREATE TABLE dbo.State (
        Id INT IDENTITY(1,1) NOT NULL,
        CountryId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Code VARCHAR(10) NOT NULL,
        GstStateCode CHAR(2) NULL,
        IsUnionTerritory BIT NOT NULL CONSTRAINT DF_State_IsUnionTerritory DEFAULT 0,
        TimeZoneId INT NULL,
        CurrencyId INT NULL,
        LanguageId INT NULL,
        GstApplicable BIT NOT NULL CONSTRAINT DF_State_GstApplicable DEFAULT 1,
        AllowNewCityCreation BIT NOT NULL CONSTRAINT DF_State_AllowNewCityCreation DEFAULT 1,
        Remarks NVARCHAR(500) NULL,
        EffectiveFrom DATE NULL,
        EffectiveTo DATE NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_State_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_State_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_State_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_State PRIMARY KEY (Id),
        CONSTRAINT UQ_State_CountryId_Code UNIQUE (CountryId, Code),
        CONSTRAINT UQ_State_CountryId_Name UNIQUE (CountryId, Name),
        CONSTRAINT FK_State_Country FOREIGN KEY (CountryId) REFERENCES dbo.Country (Id),
        CONSTRAINT FK_State_TimeZone FOREIGN KEY (TimeZoneId) REFERENCES dbo.TimeZone (Id),
        CONSTRAINT FK_State_Currency FOREIGN KEY (CurrencyId) REFERENCES dbo.Currency (Id),
        CONSTRAINT FK_State_Language FOREIGN KEY (LanguageId) REFERENCES dbo.Language (Id),
        CONSTRAINT CK_State_EffectiveRange CHECK (EffectiveTo IS NULL OR EffectiveFrom IS NULL OR EffectiveTo >= EffectiveFrom)
      );`,
    );
    await createIndex(
      qi,
      'dbo.State',
      'IX_State_TimeZoneId',
      'CREATE INDEX IX_State_TimeZoneId ON dbo.State (TimeZoneId);',
    );
    await createIndex(
      qi,
      'dbo.State',
      'IX_State_CurrencyId',
      'CREATE INDEX IX_State_CurrencyId ON dbo.State (CurrencyId);',
    );
    await createIndex(
      qi,
      'dbo.State',
      'IX_State_LanguageId',
      'CREATE INDEX IX_State_LanguageId ON dbo.State (LanguageId);',
    );

    await createTable(
      qi,
      'dbo.City',
      `CREATE TABLE dbo.City (
        Id INT IDENTITY(1,1) NOT NULL,
        StateId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Code VARCHAR(10) NULL,
        Pincode VARCHAR(10) NULL,
        TimeZoneId INT NULL,
        IsMajorCity BIT NOT NULL CONSTRAINT DF_City_IsMajorCity DEFAULT 0,
        AllowNewCinemaCreation BIT NOT NULL CONSTRAINT DF_City_AllowNewCinemaCreation DEFAULT 1,
        Remarks NVARCHAR(500) NULL,
        EffectiveFrom DATE NULL,
        EffectiveTo DATE NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_City_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_City_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_City_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_City PRIMARY KEY (Id),
        CONSTRAINT UQ_City_StateId_Name UNIQUE (StateId, Name),
        CONSTRAINT FK_City_State FOREIGN KEY (StateId) REFERENCES dbo.State (Id),
        CONSTRAINT FK_City_TimeZone FOREIGN KEY (TimeZoneId) REFERENCES dbo.TimeZone (Id),
        CONSTRAINT CK_City_EffectiveRange CHECK (EffectiveTo IS NULL OR EffectiveFrom IS NULL OR EffectiveTo >= EffectiveFrom)
      );`,
    );
    await createIndex(
      qi,
      'dbo.City',
      'IX_City_TimeZoneId',
      'CREATE INDEX IX_City_TimeZoneId ON dbo.City (TimeZoneId);',
    );

    await createTable(
      qi,
      'dbo.Genre',
      `CREATE TABLE dbo.Genre (
        Id INT IDENTITY(1,1) NOT NULL,
        Name NVARCHAR(50) NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_Genre_SortOrder DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_Genre_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Genre_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Genre_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Genre PRIMARY KEY (Id),
        CONSTRAINT UQ_Genre_Name UNIQUE (Name)
      );`,
    );

    await createTable(
      qi,
      'dbo.CensorRating',
      `CREATE TABLE dbo.CensorRating (
        Id INT IDENTITY(1,1) NOT NULL,
        CountryId INT NOT NULL,
        Code VARCHAR(10) NOT NULL,
        Name NVARCHAR(60) NOT NULL,
        MinAge TINYINT NULL,
        Description NVARCHAR(300) NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_CensorRating_SortOrder DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_CensorRating_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CensorRating_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CensorRating_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_CensorRating PRIMARY KEY (Id),
        CONSTRAINT UQ_CensorRating_CountryId_Code UNIQUE (CountryId, Code),
        CONSTRAINT FK_CensorRating_Country FOREIGN KEY (CountryId) REFERENCES dbo.Country (Id),
        CONSTRAINT CK_CensorRating_MinAge CHECK (MinAge IS NULL OR MinAge <= 21)
      );`,
    );

    await createTable(
      qi,
      'dbo.MovieFormat',
      `CREATE TABLE dbo.MovieFormat (
        Id INT IDENTITY(1,1) NOT NULL,
        Code VARCHAR(10) NOT NULL,
        Name NVARCHAR(50) NOT NULL,
        Is3D BIT NOT NULL CONSTRAINT DF_MovieFormat_Is3D DEFAULT 0,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_MovieFormat_SortOrder DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_MovieFormat_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieFormat_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieFormat_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_MovieFormat PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieFormat_Code UNIQUE (Code)
      );`,
    );

    await createTable(
      qi,
      'dbo.SoundFormat',
      `CREATE TABLE dbo.SoundFormat (
        Id INT IDENTITY(1,1) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Name NVARCHAR(50) NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_SoundFormat_SortOrder DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_SoundFormat_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_SoundFormat_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_SoundFormat_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_SoundFormat PRIMARY KEY (Id),
        CONSTRAINT UQ_SoundFormat_Code UNIQUE (Code)
      );`,
    );

    await createTable(
      qi,
      'dbo.UnitOfMeasure',
      `CREATE TABLE dbo.UnitOfMeasure (
        Id INT IDENTITY(1,1) NOT NULL,
        Code VARCHAR(10) NOT NULL,
        Name NVARCHAR(50) NOT NULL,
        Dimension VARCHAR(10) NOT NULL,
        ToBaseFactor INT NOT NULL CONSTRAINT DF_UnitOfMeasure_ToBaseFactor DEFAULT 1,
        IsBase BIT NOT NULL CONSTRAINT DF_UnitOfMeasure_IsBase DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_UnitOfMeasure_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_UnitOfMeasure_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_UnitOfMeasure_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_UnitOfMeasure PRIMARY KEY (Id),
        CONSTRAINT UQ_UnitOfMeasure_Code UNIQUE (Code),
        CONSTRAINT CK_UnitOfMeasure_Dimension CHECK (Dimension IN ('COUNT', 'MASS', 'VOLUME')),
        CONSTRAINT CK_UnitOfMeasure_ToBaseFactor CHECK (ToBaseFactor > 0)
      );`,
    );
  },

  async down(queryInterface) {
    await dropTablesIfEmpty(queryInterface, [
      'dbo.UnitOfMeasure',
      'dbo.SoundFormat',
      'dbo.MovieFormat',
      'dbo.CensorRating',
      'dbo.Genre',
      'dbo.City',
      'dbo.State',
      'dbo.Country',
      'dbo.Language',
      'dbo.TimeZone',
      'dbo.Currency',
    ]);
  },
};
