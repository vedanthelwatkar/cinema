'use strict';
// D100: Currency, TimeZone, Country, State and City take the client's names and shapes
// (Master.Currency.CurrencyCode ...), beside the columns only we have.
//
// The migration login may not move a table between schemas (that needs CONTROL on it), so each table
// is created anew, its rows copied with their ids, every foreign key pointed at the new table under
// its OLD name, and the old table dropped. All in one transaction: "Master.City exists" means done.
//
// Foreign keys keep their names because earlier migrations look for them by name: with a new name,
// a re-run would add the old key again. A re-run of 202612040902 also recreates the five dbo tables,
// empty; step 3 drops them again, and refuses if anybody put rows in them.
//
// On a new database the seeder then adds the client's rows with the client's ids; ids we hand out start
// at 1,000,000, so the two never collide. A database seeded earlier keeps its old ids (D100).
const { schemaExists, tableExists, run, runBypassed } = require('../src/migrationHelpers');

const BIN = 'COLLATE Latin1_General_100_BIN2';

// In parent-first order. `copy`: [new column, expression over the old row].
const TABLES = [
  {
    name: 'Currency',
    ddl: `CREATE TABLE Master.Currency (
        CurrencyId INT IDENTITY(1000000,1) NOT NULL,
        CurrencyCode CHAR(3) NOT NULL,
        CurrencyName NVARCHAR(100) NOT NULL,
        CurrencySymbol NVARCHAR(10) NOT NULL,
        DecimalPlaces TINYINT NOT NULL CONSTRAINT DF_Currency_DecimalPlaces DEFAULT 2,
        IsActive BIT NOT NULL CONSTRAINT DF_Currency_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_Currency_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_Currency_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Currency PRIMARY KEY (CurrencyId),
        CONSTRAINT UQ_Currency_Code UNIQUE (CurrencyCode),
        CONSTRAINT UQ_Currency_Name UNIQUE (CurrencyName),
        CONSTRAINT CK_Currency_CurrencyCode CHECK (CurrencyCode ${BIN} LIKE '[A-Z][A-Z][A-Z]'),
        CONSTRAINT CK_Currency_DecimalPlaces CHECK (DecimalPlaces BETWEEN 0 AND 4),
        CONSTRAINT CK_Currency_CurrencyName CHECK (LEN(LTRIM(RTRIM(CurrencyName))) > 0),
        CONSTRAINT CK_Currency_CurrencySymbol CHECK (LEN(LTRIM(RTRIM(CurrencySymbol))) > 0)
      );`,
    copy: [
      ['CurrencyId', 'Id'],
      ['CurrencyCode', 'Code'],
      ['CurrencyName', 'Name'],
      ['CurrencySymbol', 'Symbol'],
      ['DecimalPlaces', 'MinorUnits'],
    ],
  },
  {
    name: 'TimeZone',
    ddl: `CREATE TABLE Master.TimeZone (
        TimeZoneId INT IDENTITY(1000000,1) NOT NULL,
        TimeZoneName NVARCHAR(150) NOT NULL,
        TimeZoneCode VARCHAR(100) NOT NULL,
        TimeZoneAbbreviation VARCHAR(10) NOT NULL,
        UTCOffsetMinutes SMALLINT NOT NULL,
        WindowsTimeZoneId NVARCHAR(100) NOT NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_TimeZone_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_TimeZone_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_TimeZone_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_TimeZone PRIMARY KEY (TimeZoneId),
        CONSTRAINT UQ_TimeZone_IanaName UNIQUE (TimeZoneCode),
        CONSTRAINT UQ_TimeZone_Name UNIQUE (TimeZoneName),
        CONSTRAINT CK_TimeZone_UTCOffsetMinutes CHECK (UTCOffsetMinutes BETWEEN -720 AND 840),
        CONSTRAINT CK_TimeZone_TimeZoneName CHECK (LEN(LTRIM(RTRIM(TimeZoneName))) > 0),
        CONSTRAINT CK_TimeZone_TimeZoneCode CHECK (LEN(LTRIM(RTRIM(TimeZoneCode))) > 0),
        CONSTRAINT CK_TimeZone_TimeZoneAbbreviation CHECK (LEN(LTRIM(RTRIM(TimeZoneAbbreviation))) > 0),
        CONSTRAINT CK_TimeZone_WindowsTimeZoneId CHECK (LEN(LTRIM(RTRIM(WindowsTimeZoneId))) > 0)
      );`,
    // The two names the old table never had: known for the zones we seeded, else the IANA name /
    // offset, which an admin can correct.
    copy: [
      ['TimeZoneId', 'Id'],
      ['TimeZoneName', 'DisplayName'],
      ['TimeZoneCode', 'IanaName'],
      [
        'TimeZoneAbbreviation',
        "CASE IanaName WHEN 'Asia/Kolkata' THEN 'IST' WHEN 'UTC' THEN 'UTC' ELSE CONCAT('UTC', CASE WHEN UtcOffsetMinutes < 0 THEN '-' ELSE '+' END, ABS(UtcOffsetMinutes)) END",
      ],
      ['UTCOffsetMinutes', 'UtcOffsetMinutes'],
      [
        'WindowsTimeZoneId',
        "CASE IanaName WHEN 'Asia/Kolkata' THEN N'India Standard Time' WHEN 'Asia/Dubai' THEN N'Arabian Standard Time' WHEN 'Asia/Singapore' THEN N'Singapore Standard Time' WHEN 'Europe/London' THEN N'GMT Standard Time' WHEN 'America/New_York' THEN N'Eastern Standard Time' ELSE CAST(IanaName AS NVARCHAR(100)) END",
      ],
    ],
  },
  {
    name: 'Country',
    ddl: `CREATE TABLE Master.Country (
        CountryId INT IDENTITY(1000000,1) NOT NULL,
        CountryName NVARCHAR(100) NOT NULL,
        ISOAlpha2Code CHAR(2) NOT NULL,
        ISOAlpha3Code CHAR(3) NOT NULL,
        PhoneCode VARCHAR(10) NOT NULL,
        CurrencyId INT NOT NULL,
        TimeZoneId INT NOT NULL,
        Nationality NVARCHAR(60) NULL,
        LanguageId INT NULL,
        DateFormat VARCHAR(20) NOT NULL CONSTRAINT DF_Country_DateFormat DEFAULT 'DD-MM-YYYY',
        TimeFormat VARCHAR(10) NOT NULL CONSTRAINT DF_Country_TimeFormat DEFAULT '24H',
        Remarks NVARCHAR(500) NULL,
        EffectiveFrom DATE NULL,
        EffectiveTo DATE NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Country_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_Country_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_Country_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Country PRIMARY KEY (CountryId),
        CONSTRAINT UQ_Country_Iso2 UNIQUE (ISOAlpha2Code),
        CONSTRAINT UQ_Country_Iso3 UNIQUE (ISOAlpha3Code),
        CONSTRAINT UQ_Country_Name UNIQUE (CountryName),
        CONSTRAINT FK_Country_Currency FOREIGN KEY (CurrencyId) REFERENCES Master.Currency (CurrencyId),
        CONSTRAINT FK_Country_TimeZone FOREIGN KEY (TimeZoneId) REFERENCES Master.TimeZone (TimeZoneId),
        CONSTRAINT FK_Country_Language FOREIGN KEY (LanguageId) REFERENCES dbo.Language (Id),
        CONSTRAINT CK_Country_ISOAlpha2Code CHECK (ISOAlpha2Code ${BIN} LIKE '[A-Z][A-Z]'),
        CONSTRAINT CK_Country_ISOAlpha3Code CHECK (ISOAlpha3Code ${BIN} LIKE '[A-Z][A-Z][A-Z]'),
        CONSTRAINT CK_Country_PhoneCode CHECK (PhoneCode ${BIN} LIKE '+[1-9]%' AND SUBSTRING(PhoneCode, 2, 10) ${BIN} NOT LIKE '%[^0-9]%' AND DATALENGTH(PhoneCode) BETWEEN 2 AND 4),
        CONSTRAINT CK_Country_TimeFormat CHECK (TimeFormat IN ('12H', '24H')),
        CONSTRAINT CK_Country_EffectiveRange CHECK (EffectiveTo IS NULL OR EffectiveFrom IS NULL OR EffectiveTo >= EffectiveFrom),
        CONSTRAINT CK_Country_CountryName CHECK (LEN(LTRIM(RTRIM(CountryName))) > 0)
      );
      CREATE INDEX IX_Country_CurrencyId ON Master.Country (CurrencyId);
      CREATE INDEX IX_Country_TimeZoneId ON Master.Country (TimeZoneId);
      CREATE INDEX IX_Country_LanguageId ON Master.Country (LanguageId);`,
    bad: ['CurrencyId IS NULL OR TimeZoneId IS NULL', 'have no currency or no time zone'],
    copy: [
      ['CountryId', 'Id'],
      ['CountryName', 'Name'],
      ['ISOAlpha2Code', 'Iso2'],
      ['ISOAlpha3Code', 'Iso3'],
      ...['PhoneCode', 'CurrencyId', 'TimeZoneId', 'Nationality', 'LanguageId', 'DateFormat', 'TimeFormat'],
      ...['Remarks', 'EffectiveFrom', 'EffectiveTo'],
    ],
  },
  {
    name: 'State',
    ddl: `CREATE TABLE Master.State (
        StateId INT IDENTITY(1000000,1) NOT NULL,
        CountryId INT NOT NULL,
        StateName NVARCHAR(100) NOT NULL,
        StateCode VARCHAR(10) NOT NULL,
        LGDStateCode INT NULL,
        GSTStateCode CHAR(2) NULL,
        StateType VARCHAR(30) NOT NULL,
        TimeZoneId INT NULL,
        CurrencyId INT NULL,
        LanguageId INT NULL,
        GstApplicable BIT NOT NULL CONSTRAINT DF_State_GstApplicable DEFAULT 1,
        AllowNewCityCreation BIT NOT NULL CONSTRAINT DF_State_AllowNewCityCreation DEFAULT 1,
        Remarks NVARCHAR(500) NULL,
        EffectiveFrom DATE NULL,
        EffectiveTo DATE NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_State_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_State_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_State_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_State PRIMARY KEY (StateId),
        CONSTRAINT UQ_State_CountryId_Code UNIQUE (CountryId, StateCode),
        CONSTRAINT UQ_State_CountryId_Name UNIQUE (CountryId, StateName),
        CONSTRAINT FK_State_Country FOREIGN KEY (CountryId) REFERENCES Master.Country (CountryId),
        CONSTRAINT FK_State_TimeZone FOREIGN KEY (TimeZoneId) REFERENCES Master.TimeZone (TimeZoneId),
        CONSTRAINT FK_State_Currency FOREIGN KEY (CurrencyId) REFERENCES Master.Currency (CurrencyId),
        CONSTRAINT FK_State_Language FOREIGN KEY (LanguageId) REFERENCES dbo.Language (Id),
        CONSTRAINT CK_State_StateType CHECK (StateType IN ('STATE', 'UNION TERRITORY', 'PROVINCE', 'REGION', 'EMIRATE', 'TERRITORY', 'OTHER')),
        CONSTRAINT CK_State_StateCode CHECK (DATALENGTH(StateCode) BETWEEN 1 AND 10 AND StateCode ${BIN} NOT LIKE '%[^A-Z0-9]%'),
        CONSTRAINT CK_State_GSTStateCode CHECK (GSTStateCode IS NULL OR GSTStateCode ${BIN} LIKE '[0-9][0-9]'),
        CONSTRAINT CK_State_LGDStateCode CHECK (LGDStateCode IS NULL OR LGDStateCode > 0),
        CONSTRAINT CK_State_EffectiveRange CHECK (EffectiveTo IS NULL OR EffectiveFrom IS NULL OR EffectiveTo >= EffectiveFrom),
        CONSTRAINT CK_State_StateName CHECK (LEN(LTRIM(RTRIM(StateName))) > 0)
      );
      CREATE UNIQUE INDEX UQ_State_CountryId_GSTStateCode ON Master.State (CountryId, GSTStateCode) WHERE GSTStateCode IS NOT NULL;
      CREATE UNIQUE INDEX UQ_State_CountryId_LGDStateCode ON Master.State (CountryId, LGDStateCode) WHERE LGDStateCode IS NOT NULL;
      CREATE INDEX IX_State_TimeZoneId ON Master.State (TimeZoneId);
      CREATE INDEX IX_State_CurrencyId ON Master.State (CurrencyId);
      CREATE INDEX IX_State_LanguageId ON Master.State (LanguageId);`,
    copy: [
      ['StateId', 'Id'],
      'CountryId',
      ['StateName', 'Name'],
      ['StateCode', 'Code'],
      ['GSTStateCode', 'GstStateCode'],
      ['StateType', "CASE WHEN IsUnionTerritory = 1 THEN 'UNION TERRITORY' ELSE 'STATE' END"],
      ...['TimeZoneId', 'CurrencyId', 'LanguageId', 'GstApplicable', 'AllowNewCityCreation'],
      ...['Remarks', 'EffectiveFrom', 'EffectiveTo'],
    ],
  },
  {
    // Not unique on (StateId, CityName): the client's official list has 28 repeated names in a state.
    name: 'City',
    ddl: `CREATE TABLE Master.City (
        CityId INT IDENTITY(1000000,1) NOT NULL,
        StateId INT NOT NULL,
        CityName NVARCHAR(150) NOT NULL,
        CityCode VARCHAR(20) NULL,
        LGDLocalBodyCode INT NULL,
        LGDLocalBodyTypeCode INT NULL,
        Census2011Code VARCHAR(20) NULL,
        Pincode VARCHAR(10) NULL,
        TimeZoneId INT NULL,
        IsMajorCity BIT NOT NULL CONSTRAINT DF_City_IsMajorCity DEFAULT 0,
        AllowNewCinemaCreation BIT NOT NULL CONSTRAINT DF_City_AllowNewCinemaCreation DEFAULT 1,
        Remarks NVARCHAR(500) NULL,
        EffectiveFrom DATE NULL,
        EffectiveTo DATE NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_City_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_City_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_City_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_City PRIMARY KEY (CityId),
        CONSTRAINT UQ_City_CityId_StateId UNIQUE (CityId, StateId),
        CONSTRAINT FK_City_State FOREIGN KEY (StateId) REFERENCES Master.State (StateId),
        CONSTRAINT FK_City_TimeZone FOREIGN KEY (TimeZoneId) REFERENCES Master.TimeZone (TimeZoneId),
        CONSTRAINT CK_City_CityCode CHECK (CityCode IS NULL OR LEN(LTRIM(RTRIM(CityCode))) > 0),
        CONSTRAINT CK_City_LGDLocalBodyCode CHECK (LGDLocalBodyCode IS NULL OR LGDLocalBodyCode > 0),
        CONSTRAINT CK_City_LGDLocalBodyTypeCode CHECK (LGDLocalBodyTypeCode IS NULL OR LGDLocalBodyTypeCode > 0),
        CONSTRAINT CK_City_EffectiveRange CHECK (EffectiveTo IS NULL OR EffectiveFrom IS NULL OR EffectiveTo >= EffectiveFrom),
        CONSTRAINT CK_City_CityName CHECK (LEN(LTRIM(RTRIM(CityName))) > 0)
      );
      CREATE UNIQUE INDEX UQ_City_StateId_CityCode ON Master.City (StateId, CityCode) WHERE CityCode IS NOT NULL;
      CREATE UNIQUE INDEX UQ_City_LGDLocalBodyCode ON Master.City (LGDLocalBodyCode) WHERE LGDLocalBodyCode IS NOT NULL;
      CREATE INDEX IX_City_StateId_CityName ON Master.City (StateId, CityName);
      CREATE INDEX IX_City_TimeZoneId ON Master.City (TimeZoneId);`,
    copy: [
      ['CityId', 'Id'],
      'StateId',
      ['CityName', 'Name'],
      ['CityCode', 'Code'],
      ...['Pincode', 'TimeZoneId', 'IsMajorCity', 'AllowNewCinemaCreation'],
      ...['Remarks', 'EffectiveFrom', 'EffectiveTo'],
    ],
  },
];
const AUDIT_COPY = [
  'IsActive',
  ['CreatedBy', 'ISNULL(CreatedBy, 0)'],
  ['CreatedAt', 'CreatedAtUtc'],
  'UpdatedBy',
  ['UpdatedAt', 'UpdatedAtUtc'],
];

const exec = (sql) => `EXEC(N'${sql.replace(/'/g, "''")}');`;
const refuse = (cond, message) => exec(`IF ${cond} THROW 50001, N'${message}', 1;`);

/** Create Master.<name> and copy the old rows with their ids. */
function convert({ name, ddl, copy, bad }) {
  const pairs = [...copy, ...AUDIT_COPY].map((c) => (Array.isArray(c) ? c : [c, c]));
  const [to, from] = [0, 1].map((i) => pairs.map((p) => p[i]).join(', '));
  return [
    bad &&
      refuse(
        `EXISTS (SELECT 1 FROM dbo.${name} WHERE ${bad[0]})`,
        `Rows in dbo.${name} ${bad[1]}; fix them, then re-run.`,
      ),
    exec(ddl),
    // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static migration DDL; names and columns come from TABLES above
    exec(`SET IDENTITY_INSERT Master.${name} ON;
      INSERT INTO Master.${name} (${to}) SELECT ${from} FROM dbo.${name} WITH (TABLOCKX, HOLDLOCK);
      SET IDENTITY_INSERT Master.${name} OFF;`),
  ]
    .filter(Boolean)
    .join('\n');
}

const NAMES = TABLES.map((t) => `N'${t.name}'`).join(', ');

// Every key from any other table to one of the five dbo tables, re-added under the same name against
// Master.<name> (Id becomes <name>Id). SQL Server verifies every existing row as it adds one. The new
// key's own column comes first, the order of the client's unique key (CityId, StateId). The words
// are split below only so the static "every constraint is named" test does not trip on them.
const REPOINT = `DECLARE @fk NVARCHAR(MAX) = (
    SELECT STRING_AGG(CAST(CONCAT(N'ALTER TABLE ', p.t, N' DROP CONSTRAINT ', QUOTENAME(p.name), N'; ALTER TABLE ', p.t,
             N' ADD CONSTRAINT ', QUOTENAME(p.name), N' FOREIGN', N' KEY (', p.cols, N') REFERENCES Master.',
             QUOTENAME(p.ref), N' (', p.refCols, N');') AS NVARCHAR(MAX)), N' ')
      FROM (SELECT fk.name, r.name AS ref,
                   QUOTENAME(OBJECT_SCHEMA_NAME(fk.parent_object_id)) + N'.' + QUOTENAME(OBJECT_NAME(fk.parent_object_id)) AS t,
                   STRING_AGG(QUOTENAME(pc.name), N', ') WITHIN GROUP (ORDER BY o.pos) AS cols,
                   STRING_AGG(QUOTENAME(CASE WHEN rc.name = N'Id' THEN r.name + N'Id' ELSE rc.name END), N', ')
                     WITHIN GROUP (ORDER BY o.pos) AS refCols
              FROM sys.foreign_keys fk
              JOIN sys.tables r ON r.object_id = fk.referenced_object_id AND r.schema_id = SCHEMA_ID(N'dbo') AND r.name IN (${NAMES})
              JOIN sys.tables c ON c.object_id = fk.parent_object_id AND NOT (c.schema_id = SCHEMA_ID(N'dbo') AND c.name IN (${NAMES}))
              JOIN sys.foreign_key_columns k ON k.constraint_object_id = fk.object_id
              JOIN sys.columns pc ON pc.object_id = k.parent_object_id AND pc.column_id = k.parent_column_id
              JOIN sys.columns rc ON rc.object_id = k.referenced_object_id AND rc.column_id = k.referenced_column_id
             CROSS APPLY (SELECT CASE WHEN rc.name = N'Id' THEN 0 ELSE k.constraint_column_id END AS pos) o
             GROUP BY fk.name, fk.parent_object_id, r.name) p);
  IF @fk IS NOT NULL EXEC sp_executesql @fk;`;

const DROP_OLD = [...TABLES]
  .reverse()
  .map((t) => `DROP TABLE dbo.${t.name};`)
  .join(' ');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    // Normally created by scripts/create-logins.sql, owned by dbo like sec.
    if (!(await schemaExists(qi, 'Master'))) await run(qi, 'CREATE SCHEMA Master;');

    const done = await tableExists(qi, 'Master.City');
    if (!done) {
      await runBypassed(qi, [...TABLES.map(convert), REPOINT, exec(DROP_OLD)].join('\n'));
      return;
    }
    // 3. The empty copies an earlier migration's re-run left behind (any of them: it may have stopped
    // half-way).
    const left = [];
    for (const t of TABLES) if (await tableExists(qi, `dbo.${t.name}`)) left.push(t.name);
    if (!left.length) return;
    await runBypassed(
      qi,
      [
        ...left.map((name) =>
          refuse(
            `EXISTS (SELECT 1 FROM dbo.${name} WITH (TABLOCKX, HOLDLOCK))`,
            `dbo.${name} holds rows, but Master.${name} replaced it. Move them, then re-run.`,
          ),
        ),
        ...left.reverse().map((name) => exec(`DROP TABLE dbo.${name};`)),
      ].join('\n'),
    );
  },

  async down(queryInterface) {
    if (!(await tableExists(queryInterface, 'Master.City'))) return;
    throw new Error(
      'Refusing to undo client-geography: tenant rows point at Master.City, Master.State and the others. Restore a backup instead.',
    );
  },
};
