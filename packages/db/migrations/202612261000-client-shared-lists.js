'use strict';
// D101: five lists each company had for itself become one shared list with the client's names, columns
// and rows (platform admins edit them, like Country and State):
//   dbo.CinemaTier  -> Master.CinemaTier           dbo.CinemaRating  -> Master.CinemaGrade
//   dbo.Region      -> Master.CinemaTerritory      dbo.FilmTerritory -> Master.FilmTerritory
//   dbo.PaymentMode -> Master.PaymentMode
// Our own dbo.FilmTerritoryState (which states a territory covers) stays, per company, and points at the
// shared territory. Moving it too would break a re-run: 202612041000 would recreate it with a key to the
// equally recreated dbo.State, which 202612251000 could then not drop.
//
// The client's rows are inserted here, with the client's ids, not by the seeder: cinemas and distributor
// terms must point at them before the old tables go. Our rows are matched by code, then by name. A row in
// use that matches nothing stops the migration (publishing one company's row to all is not our call); an
// unused one is dropped with its table. Two film territories of one company that match the same row stop it
// too: one film could end up with overlapping terms in one territory. Ids we hand out later start at 1,000,000.
//
// Cinema.RegionId and Cinema.CinemaRatingId keep their names, and every foreign key keeps its name:
// earlier migrations look for both. One transaction: "Master.PaymentMode exists" means done.
const { schemaExists, tableExists, run, runBypassed } = require('../src/migrationHelpers');
const { dropPredicatesSql } = require('../src/migrationRls');

const BIN = 'COLLATE Latin1_General_100_BIN2';
const exec = (sql) => `EXEC(N'${sql.replace(/'/g, "''")}');`;
const refuse = (cond, message) => exec(`IF ${cond} THROW 50001, N'${message}', 1;`);

const CIRCUITS = [
  ['AP', 'Andhra'],
  ['ASM', 'Assam'],
  ['BIH', 'Bihar'],
  ['CI', 'Central India'],
  ['CPB', 'CP Berar', 'Central Provinces and Berar distribution circuit.'],
  ['DUP', 'Delhi-UP', 'Delhi and Uttar Pradesh distribution circuit.'],
  ['EPU', 'East Punjab'],
  ['IN', 'India', 'All India film distribution territory.', 'NATIONAL'],
  ['KL', 'Kerala'],
  ['MUM', 'Mumbai'],
  ['MYS', 'Mysore'],
  ['NIZ', 'Nizam'],
  ['ODI', 'Odisha'],
  ['RAJ', 'Rajasthan'],
  ['TN', 'Tamil Nadu'],
  ['WB', 'West Bengal'],
];
const paid = (how) => `Payment received through ${how}.`;

// `rows`: the client's, in id order from 1. `users`: [table, column, its foreign key, the key against the shared list].
// `noMerge`: two old rows of one company must not become one.
const TABLES = [
  {
    name: 'CinemaTier',
    old: 'CinemaTier',
    // Our own default codes were TIER_1 to TIER_4.
    oldCode: "REPLACE(o.Code, 'TIER_', 'TIER')",
    junk: "Code IN ('TIER_1', 'TIER_2', 'TIER_3', 'TIER_4')",
    ddl: `CREATE TABLE Master.CinemaTier (
        CinemaTierId INT IDENTITY(1000000,1) NOT NULL,
        CinemaTierName NVARCHAR(100) NOT NULL,
        CinemaTierCode VARCHAR(20) NOT NULL,
        Description NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_CinemaTier_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_CinemaTier_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaTier_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_CinemaTier PRIMARY KEY (CinemaTierId),
        CONSTRAINT UQ_CinemaTier_Code UNIQUE (CinemaTierCode),
        CONSTRAINT UQ_CinemaTier_Name UNIQUE (CinemaTierName),
        CONSTRAINT CK_CinemaTier_CinemaTierCode CHECK (DATALENGTH(CinemaTierCode) > 0 AND CinemaTierCode ${BIN} NOT LIKE '%[^A-Z0-9_]%'),
        CONSTRAINT CK_CinemaTier_CinemaTierName CHECK (LEN(LTRIM(RTRIM(CinemaTierName))) > 0)
      );`,
    columns: ['CinemaTierCode', 'CinemaTierName', 'Description'],
    rows: [
      ['METRO', 'Metro', 'Metropolitan markets.'],
      ['TIER1', 'Tier 1', 'Major urban markets.'],
      ['TIER2', 'Tier 2', 'Emerging urban markets.'],
      ['TIER3', 'Tier 3', 'Smaller urban markets.'],
      ['TIER4', 'Tier 4', 'Small towns and rural markets.'],
    ],
    users: [
      [
        'Cinema',
        'CinemaTierId',
        'FK_Cinema_CinemaTier',
        'ALTER TABLE dbo.Cinema ADD CONSTRAINT FK_Cinema_CinemaTier FOREIGN KEY (CinemaTierId) REFERENCES Master.CinemaTier (CinemaTierId);',
      ],
    ],
  },
  {
    name: 'CinemaGrade',
    old: 'CinemaRating',
    junk: "Code IN ('A_PLUS', 'B_PLUS', 'C_PLUS', 'C')",
    ddl: `CREATE TABLE Master.CinemaGrade (
        CinemaGradeId INT IDENTITY(1000000,1) NOT NULL,
        CinemaGradeName NVARCHAR(50) NOT NULL,
        CinemaGradeCode VARCHAR(10) NOT NULL,
        DisplayOrder SMALLINT NOT NULL,
        Description NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_CinemaGrade_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_CinemaGrade_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaGrade_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_CinemaGrade PRIMARY KEY (CinemaGradeId),
        CONSTRAINT UQ_CinemaGrade_Code UNIQUE (CinemaGradeCode),
        CONSTRAINT UQ_CinemaGrade_Name UNIQUE (CinemaGradeName),
        CONSTRAINT UQ_CinemaGrade_DisplayOrder UNIQUE (DisplayOrder),
        CONSTRAINT CK_CinemaGrade_DisplayOrder CHECK (DisplayOrder > 0),
        CONSTRAINT CK_CinemaGrade_CinemaGradeCode CHECK (DATALENGTH(CinemaGradeCode) > 0 AND CinemaGradeCode ${BIN} NOT LIKE '%[^A-Z0-9_]%'),
        CONSTRAINT CK_CinemaGrade_CinemaGradeName CHECK (LEN(LTRIM(RTRIM(CinemaGradeName))) > 0)
      );`,
    columns: ['CinemaGradeCode', 'CinemaGradeName', 'DisplayOrder'],
    rows: [
      ['A', 'A', 2],
      ['A_PLUS', 'A+', 1],
      ['B', 'B', 4],
      ['B_PLUS', 'B+', 3],
      ['C', 'C', 5],
    ],
    users: [
      [
        'Cinema',
        'CinemaRatingId',
        'FK_Cinema_CinemaRating',
        'ALTER TABLE dbo.Cinema ADD CONSTRAINT FK_Cinema_CinemaRating FOREIGN KEY (CinemaRatingId) REFERENCES Master.CinemaGrade (CinemaGradeId);',
      ],
    ],
  },
  {
    name: 'CinemaTerritory',
    old: 'Region',
    ddl: `CREATE TABLE Master.CinemaTerritory (
        CinemaTerritoryId INT IDENTITY(1000000,1) NOT NULL,
        CinemaTerritoryName NVARCHAR(100) NOT NULL,
        CinemaTerritoryCode VARCHAR(20) NOT NULL,
        Description NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_CinemaTerritory_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_CinemaTerritory_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_CinemaTerritory_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_CinemaTerritory PRIMARY KEY (CinemaTerritoryId),
        CONSTRAINT UQ_CinemaTerritory_Code UNIQUE (CinemaTerritoryCode),
        CONSTRAINT UQ_CinemaTerritory_Name UNIQUE (CinemaTerritoryName),
        CONSTRAINT CK_CinemaTerritory_CinemaTerritoryCode CHECK (DATALENGTH(CinemaTerritoryCode) > 0 AND CinemaTerritoryCode ${BIN} NOT LIKE '%[^A-Z0-9_]%'),
        CONSTRAINT CK_CinemaTerritory_CinemaTerritoryName CHECK (LEN(LTRIM(RTRIM(CinemaTerritoryName))) > 0)
      );`,
    columns: ['CinemaTerritoryCode', 'CinemaTerritoryName'],
    rows: [
      ['CENTRAL', 'Central'],
      ['EAST', 'East'],
      ['NORTH', 'North'],
      ['NORTHEAST', 'North East'],
      ['SOUTH', 'South'],
      ['WEST', 'West'],
    ],
    users: [
      [
        'Cinema',
        'RegionId',
        'FK_Cinema_Region',
        'ALTER TABLE dbo.Cinema ADD CONSTRAINT FK_Cinema_Region FOREIGN KEY (RegionId) REFERENCES Master.CinemaTerritory (CinemaTerritoryId);',
      ],
    ],
  },
  {
    name: 'FilmTerritory',
    old: 'FilmTerritory',
    noMerge: true,
    ddl: `CREATE TABLE Master.FilmTerritory (
        FilmTerritoryId INT IDENTITY(1000000,1) NOT NULL,
        FilmTerritoryName NVARCHAR(100) NOT NULL,
        FilmTerritoryCode VARCHAR(20) NOT NULL,
        FilmTerritoryType VARCHAR(20) NOT NULL,
        Description NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_FilmTerritory_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_FilmTerritory_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_FilmTerritory_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_FilmTerritory PRIMARY KEY (FilmTerritoryId),
        CONSTRAINT UQ_FilmTerritory_Code UNIQUE (FilmTerritoryCode),
        CONSTRAINT UQ_FilmTerritory_Name UNIQUE (FilmTerritoryName),
        CONSTRAINT CK_FilmTerritory_FilmTerritoryType CHECK (FilmTerritoryType IN ('CIRCUIT', 'NATIONAL')),
        CONSTRAINT CK_FilmTerritory_FilmTerritoryCode CHECK (DATALENGTH(FilmTerritoryCode) > 0 AND FilmTerritoryCode ${BIN} NOT LIKE '%[^A-Z0-9_]%'),
        CONSTRAINT CK_FilmTerritory_FilmTerritoryName CHECK (LEN(LTRIM(RTRIM(FilmTerritoryName))) > 0)
      );`,
    columns: ['FilmTerritoryCode', 'FilmTerritoryName', 'Description', 'FilmTerritoryType'],
    rows: CIRCUITS.map(([code, name, text = `${name} film distribution circuit.`, type = 'CIRCUIT']) => [
      code,
      name,
      text,
      type,
    ]),
    users: [
      [
        'MovieDistributor',
        'FilmTerritoryId',
        'FK_MovieDistributor_FilmTerritory',
        'ALTER TABLE dbo.MovieDistributor ADD CONSTRAINT FK_MovieDistributor_FilmTerritory FOREIGN KEY (FilmTerritoryId) REFERENCES Master.FilmTerritory (FilmTerritoryId);',
      ],
      [
        'FilmTerritoryState',
        'FilmTerritoryId',
        'FK_FilmTerritoryState_FilmTerritory',
        'ALTER TABLE dbo.FilmTerritoryState ADD CONSTRAINT FK_FilmTerritoryState_FilmTerritory FOREIGN KEY (FilmTerritoryId) REFERENCES Master.FilmTerritory (FilmTerritoryId);',
      ],
    ],
  },
  {
    name: 'PaymentMode',
    old: 'PaymentMode',
    ddl: `CREATE TABLE Master.PaymentMode (
        PaymentModeId INT IDENTITY(1000000,1) NOT NULL,
        PaymentModeName NVARCHAR(100) NOT NULL,
        PaymentModeCode VARCHAR(20) NOT NULL,
        AllowOnline BIT NOT NULL CONSTRAINT DF_PaymentMode_AllowOnline DEFAULT 0,
        AllowOffline BIT NOT NULL CONSTRAINT DF_PaymentMode_AllowOffline DEFAULT 0,
        RequiresReferenceNumber BIT NOT NULL CONSTRAINT DF_PaymentMode_RequiresReferenceNumber DEFAULT 0,
        RequiresGateway BIT NOT NULL CONSTRAINT DF_PaymentMode_RequiresGateway DEFAULT 0,
        Description NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_PaymentMode_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_PaymentMode_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_PaymentMode_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_PaymentMode PRIMARY KEY (PaymentModeId),
        CONSTRAINT UQ_PaymentMode_Code UNIQUE (PaymentModeCode),
        CONSTRAINT UQ_PaymentMode_Name UNIQUE (PaymentModeName),
        CONSTRAINT CK_PaymentMode_Allowed CHECK (IsActive = 0 OR AllowOnline = 1 OR AllowOffline = 1),
        CONSTRAINT CK_PaymentMode_PaymentModeCode CHECK (DATALENGTH(PaymentModeCode) > 0 AND PaymentModeCode ${BIN} NOT LIKE '%[^A-Z0-9_]%'),
        CONSTRAINT CK_PaymentMode_PaymentModeName CHECK (LEN(LTRIM(RTRIM(PaymentModeName))) > 0)
      );`,
    columns: [
      ...['PaymentModeCode', 'PaymentModeName', 'AllowOnline', 'AllowOffline', 'RequiresReferenceNumber'],
      'Description',
    ],
    rows: [
      ['BANKTRANSFER', 'Bank Transfer', 0, 1, 1, paid('a direct bank transfer')],
      ['CASH', 'Cash', 0, 1, 0, 'Physical cash payment.'],
      ['CCARD', 'Credit Card', 1, 1, 1, paid('a credit card')],
      ['CHEQUE', 'Cheque', 0, 1, 1, paid('a cheque')],
      ['DCARD', 'Debit Card', 1, 1, 1, paid('a debit card')],
      ['NETBANKING', 'Net Banking', 1, 1, 1, paid('internet banking')],
      ['UPI', 'UPI', 1, 1, 1, paid('Unified Payments Interface')],
    ],
    users: [],
  },
];

const lit = (v) => (typeof v === 'number' ? String(v) : `N'${v.replace(/'/g, "''")}'`);

/** Old row `o` -> the client's row, as x.NewId: by code, else by name. */
function match(t) {
  const code = t.oldCode || 'o.Code';
  return `OUTER APPLY (SELECT TOP 1 n.${t.name}Id AS NewId FROM Master.${t.name} n
         WHERE n.${t.name}Code = ${code} OR n.${t.name}Name = o.Name
         ORDER BY CASE WHEN n.${t.name}Code = ${code} THEN 0 ELSE 1 END) x`;
}

function convert(t) {
  const values = t.rows.map((r, i) => `(${[i + 1, ...r].map(lit).join(', ')})`).join(',\n        ');
  return [
    exec(t.ddl),
    // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static migration SQL; names and rows come from TABLES above
    exec(`SET IDENTITY_INSERT Master.${t.name} ON;
      INSERT INTO Master.${t.name} (${t.name}Id, ${t.columns.join(', ')}) VALUES
        ${values};
      SET IDENTITY_INSERT Master.${t.name} OFF;`),
    ...t.users.flatMap(([table, column, fk, addKey]) => [
      refuse(
        `EXISTS (SELECT 1 FROM dbo.${table} u WITH (TABLOCKX, HOLDLOCK) JOIN dbo.${t.old} o WITH (TABLOCKX, HOLDLOCK) ON o.TenantId = u.TenantId AND o.Id = u.${column} ${match(t)} WHERE x.NewId IS NULL)`,
        `dbo.${table}.${column} uses rows of dbo.${t.old} that are not in the shared list Master.${t.name}. Choose a listed row for them, then re-run.`,
      ),
      ...(t.noMerge
        ? [
            refuse(
              `EXISTS (SELECT 1 FROM dbo.${table} u JOIN dbo.${t.old} o ON o.TenantId = u.TenantId AND o.Id = u.${column} ${match(t)} GROUP BY u.TenantId, x.NewId HAVING COUNT(DISTINCT o.Id) > 1)`,
              `dbo.${table}.${column} uses two rows of dbo.${t.old} that are one row in Master.${t.name}. Keep one of them, then re-run.`,
            ),
          ]
        : []),
      exec(`ALTER TABLE dbo.${table} DROP CONSTRAINT ${fk};`),
      // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static migration SQL for every tenant, joined on TenantId
      exec(`UPDATE u SET ${column} = x.NewId FROM dbo.${table} u
        JOIN dbo.${t.old} o ON o.TenantId = u.TenantId AND o.Id = u.${column} ${match(t)};`),
      exec(addKey),
    ]),
  ].join('\n');
}

const OLD = TABLES.map((t) => t.old);

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    if (!(await schemaExists(qi, 'Master'))) await run(qi, 'CREATE SCHEMA Master;');
    const done = await tableExists(qi, 'Master.PaymentMode');

    const left = [];
    for (const name of OLD) if (await tableExists(qi, `dbo.${name}`)) left.push(name);
    if (!left.length) return;
    const drops = [
      exec(dropPredicatesSql(left.map((name) => `dbo.${name}`))),
      ...left.map((name) => exec(`DROP TABLE dbo.${name};`)),
    ];
    if (!done) {
      await runBypassed(qi, [...TABLES.map(convert), ...drops].join('\n'));
      return;
    }
    // A re-run of the earlier migrations recreated the old tables: empty, or with only the default tiers
    // and ratings 202612220900 gives every company. Anything else is somebody's data: stop.
    const strays = left.map((name) => {
      const { junk } = TABLES.find((t) => t.old === name) || {};
      return refuse(
        // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static migration SQL; names come from TABLES above
        `EXISTS (SELECT 1 FROM dbo.${name} WITH (TABLOCKX, HOLDLOCK)${junk ? ` WHERE NOT (${junk})` : ''})`,
        `dbo.${name} holds rows, but a shared list in schema Master replaced it. Move them, then re-run.`,
      );
    });
    await runBypassed(qi, [...strays, ...drops].join('\n'));
  },

  async down(queryInterface) {
    if (!(await tableExists(queryInterface, 'Master.PaymentMode'))) return;
    throw new Error(
      'Refusing to undo client-shared-lists: cinemas and distributor terms point at the shared lists. Restore a backup instead.',
    );
  },
};
