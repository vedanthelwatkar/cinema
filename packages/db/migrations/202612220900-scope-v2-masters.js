'use strict';
// Scope v2 masters (D73, docs/scope.md → Masters):
// - Global masters (no TenantId, no RLS; platform admins edit, every staff user reads):
//   ProjectionType (DCI / non-DCI), FilmIndustry, Bank, PaymentGateway. Seeded by the
//   global-masters seeder.
// - Tenant master CinemaRating (A+, B+, C+, C by default; Q37), same shape as CinemaTier plus
//   SortOrder, joined to sec.TenantPolicy in the same transaction (createTenantTable).
// - New optional references: Cinema.CinemaRatingId (composite FK, same tenant),
//   Screen.ProjectionTypeId, Movie.FilmIndustryId (global).
// - Existing tenants get the default cinema tiers (Tier 1–4) and ratings where neither the code
//   nor the name is taken yet. New tenants get them at creation (platform.service).
// Adds tables, nullable columns and default rows: down() refuses.
const {
  createTable,
  createTenantTable,
  createIndex,
  columnExists,
  addConstraint,
  run,
  runBypassed,
} = require('../src/migrationHelpers');

const GLOBAL_TABLES = {
  'dbo.ProjectionType': `CREATE TABLE dbo.ProjectionType (
        Id INT IDENTITY(1,1) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Name NVARCHAR(50) NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_ProjectionType_SortOrder DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_ProjectionType_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ProjectionType_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ProjectionType_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_ProjectionType PRIMARY KEY (Id),
        CONSTRAINT UQ_ProjectionType_Code UNIQUE (Code),
        CONSTRAINT UQ_ProjectionType_Name UNIQUE (Name),
        CONSTRAINT CK_ProjectionType_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1)
      );`,
  'dbo.FilmIndustry': `CREATE TABLE dbo.FilmIndustry (
        Id INT IDENTITY(1,1) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Name NVARCHAR(50) NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_FilmIndustry_SortOrder DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_FilmIndustry_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_FilmIndustry_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_FilmIndustry_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_FilmIndustry PRIMARY KEY (Id),
        CONSTRAINT UQ_FilmIndustry_Code UNIQUE (Code),
        CONSTRAINT UQ_FilmIndustry_Name UNIQUE (Name),
        CONSTRAINT CK_FilmIndustry_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1)
      );`,
  'dbo.Bank': `CREATE TABLE dbo.Bank (
        Id INT IDENTITY(1,1) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        IfscPrefix CHAR(4) NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_Bank_SortOrder DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_Bank_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Bank_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Bank_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Bank PRIMARY KEY (Id),
        CONSTRAINT UQ_Bank_Code UNIQUE (Code),
        CONSTRAINT UQ_Bank_Name UNIQUE (Name),
        CONSTRAINT CK_Bank_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1),
        CONSTRAINT CK_Bank_IfscPrefix CHECK (IfscPrefix IS NULL OR IfscPrefix LIKE '[A-Z][A-Z][A-Z][A-Z]' COLLATE Latin1_General_BIN2)
      );`,
  'dbo.PaymentGateway': `CREATE TABLE dbo.PaymentGateway (
        Id INT IDENTITY(1,1) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Name NVARCHAR(50) NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_PaymentGateway_SortOrder DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_PaymentGateway_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_PaymentGateway_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_PaymentGateway_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_PaymentGateway PRIMARY KEY (Id),
        CONSTRAINT UQ_PaymentGateway_Code UNIQUE (Code),
        CONSTRAINT UQ_PaymentGateway_Name UNIQUE (Name),
        CONSTRAINT CK_PaymentGateway_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1)
      );`,
};

const CINEMA_RATING = `CREATE TABLE dbo.CinemaRating (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        Code VARCHAR(20) NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_CinemaRating_SortOrder DEFAULT 0,
        Description NVARCHAR(300) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_CinemaRating_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaRating_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaRating_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_CinemaRating PRIMARY KEY (Id),
        CONSTRAINT UQ_CinemaRating_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_CinemaRating_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_CinemaRating_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_CinemaRating_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_CinemaRating_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1)
      );`;

// Default rows for tenants that existed before this migration (static; codes match
// TENANT_DEFAULT_MASTERS in @cbp/common/constants).
const SEED_EXISTING_TENANTS = `
INSERT INTO dbo.CinemaTier (TenantId, Name, Code)
SELECT t.Id, d.Name, d.Code
FROM dbo.Tenant t
CROSS JOIN (VALUES (N'Tier 1', 'TIER_1'), (N'Tier 2', 'TIER_2'), (N'Tier 3', 'TIER_3'), (N'Tier 4', 'TIER_4')) d (Name, Code)
WHERE NOT EXISTS (SELECT 1 FROM dbo.CinemaTier x WHERE x.TenantId = t.Id AND (x.Code = d.Code OR x.Name = d.Name));
INSERT INTO dbo.CinemaRating (TenantId, Name, Code, SortOrder)
SELECT t.Id, d.Name, d.Code, d.SortOrder
FROM dbo.Tenant t
CROSS JOIN (VALUES (N'A+', 'A_PLUS', 1), (N'B+', 'B_PLUS', 2), (N'C+', 'C_PLUS', 3), (N'C', 'C', 4)) d (Name, Code, SortOrder)
WHERE NOT EXISTS (SELECT 1 FROM dbo.CinemaRating x WHERE x.TenantId = t.Id AND (x.Code = d.Code OR x.Name = d.Name));`;

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    for (const [name, ddl] of Object.entries(GLOBAL_TABLES)) await createTable(qi, name, ddl);
    await createTenantTable(qi, 'dbo.CinemaRating', CINEMA_RATING);

    if (!(await columnExists(qi, 'dbo.Cinema', 'CinemaRatingId')))
      await run(qi, 'ALTER TABLE dbo.Cinema ADD CinemaRatingId INT NULL;');
    await addConstraint(
      qi,
      'FK_Cinema_CinemaRating',
      'ALTER TABLE dbo.Cinema ADD CONSTRAINT FK_Cinema_CinemaRating FOREIGN KEY (TenantId, CinemaRatingId) REFERENCES dbo.CinemaRating (TenantId, Id);',
    );
    await createIndex(
      qi,
      'dbo.Cinema',
      'IX_Cinema_TenantId_CinemaRatingId',
      'CREATE INDEX IX_Cinema_TenantId_CinemaRatingId ON dbo.Cinema (TenantId, CinemaRatingId) WHERE CinemaRatingId IS NOT NULL;',
    );

    if (!(await columnExists(qi, 'dbo.Screen', 'ProjectionTypeId')))
      await run(qi, 'ALTER TABLE dbo.Screen ADD ProjectionTypeId INT NULL;');
    await addConstraint(
      qi,
      'FK_Screen_ProjectionType',
      'ALTER TABLE dbo.Screen ADD CONSTRAINT FK_Screen_ProjectionType FOREIGN KEY (ProjectionTypeId) REFERENCES dbo.ProjectionType (Id);',
    );
    await createIndex(
      qi,
      'dbo.Screen',
      'IX_Screen_TenantId_ProjectionTypeId',
      'CREATE INDEX IX_Screen_TenantId_ProjectionTypeId ON dbo.Screen (TenantId, ProjectionTypeId) WHERE ProjectionTypeId IS NOT NULL;',
    );

    if (!(await columnExists(qi, 'dbo.Movie', 'FilmIndustryId')))
      await run(qi, 'ALTER TABLE dbo.Movie ADD FilmIndustryId INT NULL;');
    await addConstraint(
      qi,
      'FK_Movie_FilmIndustry',
      'ALTER TABLE dbo.Movie ADD CONSTRAINT FK_Movie_FilmIndustry FOREIGN KEY (FilmIndustryId) REFERENCES dbo.FilmIndustry (Id);',
    );
    await createIndex(
      qi,
      'dbo.Movie',
      'IX_Movie_TenantId_FilmIndustryId',
      'CREATE INDEX IX_Movie_TenantId_FilmIndustryId ON dbo.Movie (TenantId, FilmIndustryId) WHERE FilmIndustryId IS NOT NULL;',
    );

    await runBypassed(qi, SEED_EXISTING_TENANTS);
  },

  async down() {
    // The default rows seeded for every tenant are data, and Cinema/Screen/Movie now reference
    // the new tables: dropping them would lose both.
    throw new Error(
      '202612220900-scope-v2-masters: down() refuses to drop ProjectionType, FilmIndustry, Bank, PaymentGateway, CinemaRating and the new columns',
    );
  },
};
