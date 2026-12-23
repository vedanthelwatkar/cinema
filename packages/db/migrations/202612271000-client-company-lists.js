'use strict';
// D102: the last of the client's small lists.
//   Shared, with the client's rows and ids: Master.SalesChannelCategory, System.Module,
//   Master.CinemaBusinessHours. Per company (TenantId, RLS), with the client's columns:
//   dbo.CinemaType -> Master.CinemaType, dbo.SalesChannel -> Master.SalesChannel.
//
// The per-company rows keep their ids. Every company gets the client's cinema types it does not have yet, and
// its box office channel takes the client's code and name (POS -> BOXOFFICEPOS). SalesChannel.ChannelType
// stays beside the client's SalesChannelCategoryId; one foreign key over both keeps them in step.
//
// Cinema.CinemaBusinessHoursId points at the shared row a cinema picked; BusinessDayStartHour stays the value
// the code reads. An hour in use that the client has no row for gets one, so every cinema has a row.
//
// Order: the two lists SalesChannel depends on, the two per-company tables (empty), then everything else in
// one transaction that creates Master.CinemaBusinessHours: "it exists" means done. Foreign keys keep their
// names, because earlier migrations look for them. A re-run of 202612041000 recreates the two old
// tables, empty; they are dropped again, and the migration refuses if anybody put rows in them.
const { schemaExists, tableExists, createTenantTable, run, runBypassed } = require('../src/migrationHelpers');
const { dropPredicatesSql } = require('../src/migrationRls');

const BIN = 'COLLATE Latin1_General_100_BIN2';
const exec = (sql) => `EXEC(N'${sql.replace(/'/g, "''")}');`;
const refuse = (cond, message) => exec(`IF ${cond} THROW 50001, N'${message.replace(/'/g, "''")}', 1;`);

const CATEGORY = `CREATE TABLE Master.SalesChannelCategory (
        SalesChannelCategoryId INT IDENTITY(1000000,1) NOT NULL,
        CategoryCode VARCHAR(20) NOT NULL,
        CategoryName NVARCHAR(100) NOT NULL,
        RequiresChannelCredentials BIT NOT NULL,
        RequiresLicenseKey BIT NOT NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_SalesChannelCategory_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_SalesChannelCategory_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_SalesChannelCategory_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_SalesChannelCategory PRIMARY KEY (SalesChannelCategoryId),
        CONSTRAINT UQ_SalesChannelCategory_Code UNIQUE (CategoryCode),
        CONSTRAINT UQ_SalesChannelCategory_Name UNIQUE (CategoryName),
        CONSTRAINT UQ_SalesChannelCategory_Id_Code UNIQUE (SalesChannelCategoryId, CategoryCode),
        CONSTRAINT CK_SalesChannelCategory_CategoryCode CHECK (CategoryCode IN ('ONLINE', 'OFFLINE')),
        CONSTRAINT CK_SalesChannelCategory_CategoryName CHECK (LEN(LTRIM(RTRIM(CategoryName))) > 0),
        CONSTRAINT CK_SalesChannelCategory_RequireCredentials CHECK (RequiresChannelCredentials = 1
          AND ((CategoryCode = 'ONLINE' AND RequiresLicenseKey = 1) OR (CategoryCode = 'OFFLINE' AND RequiresLicenseKey = 0)))
      );`;
const CATEGORY_ROWS = `SET IDENTITY_INSERT Master.SalesChannelCategory ON;
      INSERT INTO Master.SalesChannelCategory (SalesChannelCategoryId, CategoryCode, CategoryName, RequiresChannelCredentials, RequiresLicenseKey)
        VALUES (1, 'OFFLINE', N'Offline', 1, 0), (2, 'ONLINE', N'Online', 1, 1);
      SET IDENTITY_INSERT Master.SalesChannelCategory OFF;`;

const MODULE = `CREATE TABLE System.Module (
        ModuleId INT IDENTITY(1000000,1) NOT NULL,
        ModuleCode VARCHAR(30) NOT NULL,
        ModuleName NVARCHAR(100) NOT NULL,
        Description NVARCHAR(500) NULL,
        DisplayOrder SMALLINT NOT NULL,
        IsSalesModule BIT NOT NULL CONSTRAINT DF_Module_IsSalesModule DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_Module_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_Module_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_Module_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Module PRIMARY KEY (ModuleId),
        CONSTRAINT UQ_Module_Code UNIQUE (ModuleCode),
        CONSTRAINT UQ_Module_Name UNIQUE (ModuleName),
        CONSTRAINT UQ_Module_DisplayOrder UNIQUE (DisplayOrder),
        CONSTRAINT CK_Module_DisplayOrder CHECK (DisplayOrder > 0),
        CONSTRAINT CK_Module_ModuleCode CHECK (DATALENGTH(ModuleCode) > 0 AND ModuleCode ${BIN} NOT LIKE '%[^A-Z0-9_]%'),
        CONSTRAINT CK_Module_ModuleName CHECK (LEN(LTRIM(RTRIM(ModuleName))) > 0)
      );`;
const MODULE_ROWS = `SET IDENTITY_INSERT System.Module ON;
      INSERT INTO System.Module (ModuleId, ModuleCode, ModuleName, Description, DisplayOrder, IsSalesModule) VALUES
        (1, 'FNB', N'Food & Beverages', N'Food and beverage sales, orders, refunds and concession operations.', 2, 1),
        (2, 'TICKETING', N'Ticketing', N'Cinema ticket sales, bookings, cancellations and related operations.', 1, 1);
      SET IDENTITY_INSERT System.Module OFF;`;

const HOURS = `CREATE TABLE Master.CinemaBusinessHours (
        CinemaBusinessHoursId INT IDENTITY(1000000,1) NOT NULL,
        BusinessHoursName NVARCHAR(100) NOT NULL,
        BusinessHoursCode VARCHAR(20) NOT NULL,
        BusinessDayStartTime TIME(0) NOT NULL,
        DefaultIntervalMinutes SMALLINT NOT NULL CONSTRAINT DF_CinemaBusinessHours_DefaultIntervalMinutes DEFAULT 15,
        Description NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_CinemaBusinessHours_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_CinemaBusinessHours_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaBusinessHours_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_CinemaBusinessHours PRIMARY KEY (CinemaBusinessHoursId),
        CONSTRAINT UQ_CinemaBusinessHours_Code UNIQUE (BusinessHoursCode),
        CONSTRAINT UQ_CinemaBusinessHours_Name UNIQUE (BusinessHoursName),
        CONSTRAINT CK_CinemaBusinessHours_DefaultIntervalMinutes CHECK (DefaultIntervalMinutes BETWEEN 1 AND 1440),
        CONSTRAINT CK_CinemaBusinessHours_WholeHour CHECK (DATEPART(MINUTE, BusinessDayStartTime) = 0 AND DATEPART(SECOND, BusinessDayStartTime) = 0),
        CONSTRAINT CK_CinemaBusinessHours_BusinessHoursCode CHECK (DATALENGTH(BusinessHoursCode) > 0 AND BusinessHoursCode ${BIN} NOT LIKE '%[^A-Z0-9_]%'),
        CONSTRAINT CK_CinemaBusinessHours_BusinessHoursName CHECK (LEN(LTRIM(RTRIM(BusinessHoursName))) > 0)
      );`;
// The client's two rows, then one for every other hour a cinema or a company's default uses.
const HOURS_ROWS = `SET IDENTITY_INSERT Master.CinemaBusinessHours ON;
      INSERT INTO Master.CinemaBusinessHours (CinemaBusinessHoursId, BusinessHoursCode, BusinessHoursName, BusinessDayStartTime, Description) VALUES
        (1, 'BH0000', N'Midnight to Midnight', '00:00', N'Business day starts at midnight and ends at midnight the following day.'),
        (2, 'BH0600', N'06 AM to 06 AM', '06:00', N'Business day starts at 06:00 AM and ends at 06:00 AM the following day.');
      SET IDENTITY_INSERT Master.CinemaBusinessHours OFF;
      INSERT INTO Master.CinemaBusinessHours (BusinessHoursCode, BusinessHoursName, BusinessDayStartTime)
        SELECT 'BH' + RIGHT('0' + CAST(x.H AS VARCHAR(2)), 2) + '00', l.Label + N' to ' + l.Label, TIMEFROMPARTS(x.H, 0, 0, 0, 0)
          FROM (SELECT CAST(BusinessDayStartHour AS INT) AS H FROM dbo.Cinema
                UNION SELECT TRY_CONVERT(INT, Value) FROM dbo.TenantSetting WHERE [Key] = 'BUSINESS_DAY_START_HOUR') x
          CROSS APPLY (SELECT RIGHT(N'0' + CAST((x.H + 11) % 12 + 1 AS NVARCHAR(2)), 2) + CASE WHEN x.H < 12 THEN N' AM' ELSE N' PM' END AS Label) l
         WHERE x.H BETWEEN 1 AND 23 AND x.H <> 6;`;

const TYPES = [
  ['DOME', 'Dome Cinema', 'Cinema operating within a dome structure.'],
  ['DRIVEIN', 'Drive-In Cinema', 'Outdoor cinema designed for viewing from vehicles.'],
  ['MINI', 'Miniplex', 'Compact cinema format.'],
  ['MULTI', 'Multiplex', 'Cinema with multiple screens.'],
  ['SINGLE', 'Single Screen', 'Cinema operating with a single screen.'],
];

// Our codes allowed "-", the client's do not.
const CODE = "REPLACE(o.Code, '-', '_')";
const CHANNEL_CODE = `CASE WHEN o.IsSystem = 1 AND o.Code = 'POS' THEN 'BOXOFFICEPOS' ELSE ${CODE} END`;
const CHANNEL_NAME = "CASE WHEN o.IsSystem = 1 AND o.Code = 'POS' THEN N'BoxOfficePOS' ELSE o.Name END";
const clash = (table, code, name) =>
  refuse(
    `EXISTS (SELECT 1 FROM dbo.${table} o WITH (TABLOCKX, HOLDLOCK) GROUP BY o.TenantId, ${code} HAVING COUNT(*) > 1)
      OR EXISTS (SELECT 1 FROM dbo.${table} o GROUP BY o.TenantId, ${name} HAVING COUNT(*) > 1)`,
    `Two rows of one company in dbo.${table} would get the same code or name (- becomes _, and the box office channel becomes BOXOFFICEPOS). Rename one, then re-run.`,
  );

const AUDIT = 'IsActive, CreatedBy, CreatedAt, UpdatedBy, UpdatedAt';
const OLD_AUDIT = 'o.IsActive, ISNULL(o.CreatedBy, 0), o.CreatedAtUtc, o.UpdatedBy, o.UpdatedAtUtc';
const KEYS = [
  [
    'Cinema',
    'FK_Cinema_CinemaType',
    'CONSTRAINT FK_Cinema_CinemaType FOREIGN KEY (TenantId, CinemaTypeId) REFERENCES Master.CinemaType (TenantId, CinemaTypeId)',
  ],
  [
    'OnlineSeatRule',
    'FK_OnlineSeatRule_SalesChannel',
    'CONSTRAINT FK_OnlineSeatRule_SalesChannel FOREIGN KEY (TenantId, SalesChannelId) REFERENCES Master.SalesChannel (TenantId, SalesChannelId)',
  ],
  [
    'MovieSalesChannel',
    'FK_MovieSalesChannel_SalesChannel',
    'CONSTRAINT FK_MovieSalesChannel_SalesChannel FOREIGN KEY (TenantId, SalesChannelId) REFERENCES Master.SalesChannel (TenantId, SalesChannelId)',
  ],
];
const OLD = ['CinemaType', 'SalesChannel'];

const convert = () =>
  [
    clash('CinemaType', CODE, 'o.Name'),
    clash('SalesChannel', CHANNEL_CODE, CHANNEL_NAME),
    // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static migration SQL for every tenant; each row keeps its TenantId
    exec(`SET IDENTITY_INSERT Master.CinemaType ON;
      INSERT INTO Master.CinemaType (CinemaTypeId, TenantId, CinemaTypeCode, CinemaTypeName, Description, ${AUDIT})
        SELECT o.Id, o.TenantId, ${CODE}, o.Name, o.Description, ${OLD_AUDIT} FROM dbo.CinemaType o;
      SET IDENTITY_INSERT Master.CinemaType OFF;`),
    // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static migration SQL for every tenant; each row takes the tenant it is made for
    exec(`INSERT INTO Master.CinemaType (TenantId, CinemaTypeCode, CinemaTypeName, Description)
      SELECT t.Id, v.Code, v.Name, v.Description FROM dbo.Tenant t
        CROSS JOIN (VALUES ${TYPES.map((r) => `(${r.map((v) => `N'${v}'`).join(', ')})`).join(', ')}) v (Code, Name, Description)
       WHERE NOT EXISTS (SELECT 1 FROM Master.CinemaType c WHERE c.TenantId = t.Id AND (c.CinemaTypeCode = v.Code OR c.CinemaTypeName = v.Name));`),
    // A channel sold everything until now, so it keeps both modules; the client's box office sells tickets only.
    // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static migration SQL for every tenant; each row keeps its TenantId
    exec(`SET IDENTITY_INSERT Master.SalesChannel ON;
      INSERT INTO Master.SalesChannel (SalesChannelId, TenantId, SalesChannelCategoryId, ChannelType, SalesChannelCode, SalesChannelName, Description, IsSystem, AllowedModules, ${AUDIT})
        SELECT o.Id, o.TenantId, CASE o.ChannelType WHEN 'ONLINE' THEN 2 ELSE 1 END, o.ChannelType, ${CHANNEL_CODE}, ${CHANNEL_NAME}, o.Description, o.IsSystem,
               CASE WHEN o.IsSystem = 1 AND o.Code = 'POS' THEN N'["TICKETING"]' ELSE N'["TICKETING","FNB"]' END, ${OLD_AUDIT}
          FROM dbo.SalesChannel o;
      SET IDENTITY_INSERT Master.SalesChannel OFF;`),
    ...KEYS.map(([table, fk, ddl]) =>
      exec(`ALTER TABLE dbo.${table} DROP CONSTRAINT ${fk};
      ALTER TABLE dbo.${table} ADD ${ddl};`),
    ),
    exec(HOURS),
    exec(HOURS_ROWS),
    exec('ALTER TABLE dbo.Cinema ADD CinemaBusinessHoursId INT NULL;'),
    // tenancy-check: allow static migration SQL for every tenant; the shared list has no TenantId
    exec(`UPDATE c SET CinemaBusinessHoursId = h.CinemaBusinessHoursId FROM dbo.Cinema c
        JOIN Master.CinemaBusinessHours h ON DATEPART(HOUR, h.BusinessDayStartTime) = c.BusinessDayStartHour;`),
    exec(`ALTER TABLE dbo.Cinema ADD CONSTRAINT FK_Cinema_CinemaBusinessHours FOREIGN KEY (CinemaBusinessHoursId)
        REFERENCES Master.CinemaBusinessHours (CinemaBusinessHoursId);`),
    exec('CREATE INDEX IX_Cinema_CinemaBusinessHoursId ON dbo.Cinema (CinemaBusinessHoursId);'),
  ].join('\n');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    if (!(await schemaExists(qi, 'System'))) await run(qi, 'CREATE SCHEMA System;');
    if (!(await tableExists(qi, 'Master.SalesChannelCategory')))
      await runBypassed(qi, `${exec(CATEGORY)}\n${exec(CATEGORY_ROWS)}`);
    if (!(await tableExists(qi, 'System.Module')))
      await runBypassed(qi, `${exec(MODULE)}\n${exec(MODULE_ROWS)}`);

    await createTenantTable(
      qi,
      'Master.CinemaType',
      `CREATE TABLE Master.CinemaType (
        CinemaTypeId INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CinemaTypeName NVARCHAR(100) NOT NULL,
        CinemaTypeCode VARCHAR(20) NOT NULL,
        Description NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_CinemaType_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_CinemaType_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaType_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_CinemaType PRIMARY KEY (CinemaTypeId),
        CONSTRAINT UQ_CinemaType_TenantId_Id UNIQUE (TenantId, CinemaTypeId),
        CONSTRAINT UQ_CinemaType_TenantId_Code UNIQUE (TenantId, CinemaTypeCode),
        CONSTRAINT UQ_CinemaType_TenantId_Name UNIQUE (TenantId, CinemaTypeName),
        CONSTRAINT FK_CinemaType_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_CinemaType_CinemaTypeCode CHECK (DATALENGTH(CinemaTypeCode) > 0 AND CinemaTypeCode ${BIN} NOT LIKE '%[^A-Z0-9_]%'),
        CONSTRAINT CK_CinemaType_CinemaTypeName CHECK (LEN(LTRIM(RTRIM(CinemaTypeName))) > 0)
      );`,
    );
    // The client's API credential columns are here for the partner API (docs/partner-api.md); nothing reads
    // or writes them yet. The client checks JSON arrays with ISJSON(x, ARRAY), which SQL Server 2019 lacks.
    await createTenantTable(
      qi,
      'Master.SalesChannel',
      `CREATE TABLE Master.SalesChannel (
        SalesChannelId INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        SalesChannelCategoryId INT NOT NULL,
        ChannelType VARCHAR(20) NOT NULL,
        SalesChannelCode VARCHAR(30) NOT NULL,
        SalesChannelName NVARCHAR(150) NOT NULL,
        Description NVARCHAR(500) NULL,
        IsSystem BIT NOT NULL CONSTRAINT DF_SalesChannel_IsSystem DEFAULT 0,
        AllowedModules NVARCHAR(MAX) NOT NULL CONSTRAINT DF_SalesChannel_AllowedModules DEFAULT N'[]',
        Username VARCHAR(100) NULL,
        PasswordHash NVARCHAR(255) NULL,
        LicenseKeyHash VARBINARY(32) NULL,
        LicenseValidFrom DATETIME2(3) NULL,
        LicenseValidTo DATETIME2(3) NULL,
        RequireIPAllowlist BIT NOT NULL CONSTRAINT DF_SalesChannel_RequireIPAllowlist DEFAULT 1,
        AllowedIPRanges NVARCHAR(MAX) NULL,
        IsAPIEnabled BIT NOT NULL CONSTRAINT DF_SalesChannel_IsAPIEnabled DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_SalesChannel_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_SalesChannel_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_SalesChannel_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_SalesChannel PRIMARY KEY (SalesChannelId),
        CONSTRAINT UQ_SalesChannel_TenantId_Id UNIQUE (TenantId, SalesChannelId),
        CONSTRAINT UQ_SalesChannel_TenantId_Code UNIQUE (TenantId, SalesChannelCode),
        CONSTRAINT UQ_SalesChannel_TenantId_Name UNIQUE (TenantId, SalesChannelName),
        CONSTRAINT FK_SalesChannel_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_SalesChannel_SalesChannelCategory FOREIGN KEY (SalesChannelCategoryId, ChannelType)
          REFERENCES Master.SalesChannelCategory (SalesChannelCategoryId, CategoryCode),
        CONSTRAINT CK_SalesChannel_ChannelType CHECK (ChannelType IN ('ONLINE', 'OFFLINE')),
        CONSTRAINT CK_SalesChannel_SalesChannelCode CHECK (DATALENGTH(SalesChannelCode) > 0 AND SalesChannelCode ${BIN} NOT LIKE '%[^A-Z0-9_]%'),
        CONSTRAINT CK_SalesChannel_SalesChannelName CHECK (LEN(LTRIM(RTRIM(SalesChannelName))) > 0),
        CONSTRAINT CK_SalesChannel_AllowedModules CHECK (ISJSON(AllowedModules) = 1 AND LEFT(LTRIM(AllowedModules), 1) = N'['),
        CONSTRAINT CK_SalesChannel_Username CHECK (Username IS NULL OR LEN(LTRIM(RTRIM(Username))) > 0),
        CONSTRAINT CK_SalesChannel_LicenseKeyHash CHECK (LicenseKeyHash IS NULL OR DATALENGTH(LicenseKeyHash) = 32),
        CONSTRAINT CK_SalesChannel_LicenseValidity CHECK (LicenseValidFrom IS NULL OR LicenseValidTo IS NULL OR LicenseValidTo > LicenseValidFrom),
        CONSTRAINT CK_SalesChannel_RequireIPAllowlist CHECK (RequireIPAllowlist = 1),
        CONSTRAINT CK_SalesChannel_AllowedIPRanges CHECK (AllowedIPRanges IS NULL OR (ISJSON(AllowedIPRanges) = 1 AND LEFT(LTRIM(AllowedIPRanges), 1) = N'[')),
        CONSTRAINT CK_SalesChannel_IsAPIEnabled CHECK (IsAPIEnabled = 0 OR (IsActive = 1 AND Username IS NOT NULL
          AND PasswordHash IS NOT NULL AND LEN(LTRIM(RTRIM(PasswordHash))) > 0 AND AllowedIPRanges IS NOT NULL))
      );
      CREATE UNIQUE INDEX UQ_SalesChannel_LicenseKeyHash_Set ON Master.SalesChannel (LicenseKeyHash) WHERE LicenseKeyHash IS NOT NULL;
      CREATE UNIQUE INDEX UQ_SalesChannel_Username_Set ON Master.SalesChannel (Username) WHERE Username IS NOT NULL;`,
    );

    const left = [];
    for (const name of OLD) if (await tableExists(qi, `dbo.${name}`)) left.push(name);
    if (!left.length) return;
    const done = await tableExists(qi, 'Master.CinemaBusinessHours');
    const strays = left.map((name) =>
      refuse(
        // tenancy-check: allow static migration SQL; names come from OLD above
        `EXISTS (SELECT 1 FROM dbo.${name} WITH (TABLOCKX, HOLDLOCK))`,
        `dbo.${name} holds rows, but Master.${name} replaced it. Move them, then re-run.`,
      ),
    );
    await runBypassed(
      qi,
      [
        ...(done ? strays : [convert()]),
        exec(dropPredicatesSql(left.map((name) => `dbo.${name}`))),
        ...left.map((name) => exec(`DROP TABLE dbo.${name};`)),
      ].join('\n'),
    );
  },

  async down(queryInterface) {
    if (!(await tableExists(queryInterface, 'Master.CinemaBusinessHours'))) return;
    throw new Error(
      'Refusing to undo client-company-lists: cinemas, films and seat rules point at the new tables. Restore a backup instead.',
    );
  },
};
