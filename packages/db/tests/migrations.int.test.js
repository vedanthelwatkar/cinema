'use strict';
// 6. Every migration (and seeder) runs twice cleanly; the RLS policy covers every tenant table.
const { Sequelize, QueryTypes } = require('sequelize');
const { migratorSequelize, list } = require('../../../scripts/integration/migrator');

let sequelize;
beforeAll(() => {
  sequelize = migratorSequelize();
});
afterAll(() => sequelize && sequelize.close());

const count = async (sql) => (await sequelize.query(sql, { type: QueryTypes.SELECT }))[0].n;

test.each(list('migrations').map((m) => [m.name, m.mod]))('%s runs twice cleanly', async (name, mod) => {
  const qi = sequelize.getQueryInterface();
  await mod.up(qi, Sequelize);
  await mod.up(qi, Sequelize);
});

test('seeders run twice without duplicating rows', async () => {
  const qi = sequelize.getQueryInterface();
  const before = await count('SELECT COUNT(*) AS n FROM Master.City');
  for (const s of list('seeders')) await s.mod.up(qi, Sequelize);
  for (const s of list('seeders')) await s.mod.up(qi, Sequelize);
  expect(await count('SELECT COUNT(*) AS n FROM Master.City')).toBe(before);
  expect(
    await count(
      "SELECT COUNT(*) AS n FROM Master.State s JOIN Master.Country c ON c.CountryId = s.CountryId WHERE c.ISOAlpha2Code = 'IN'",
    ),
  ).toBe(36);
});

test('RCSI and snapshot isolation are on', async () => {
  const [row] = await sequelize.query(
    'SELECT is_read_committed_snapshot_on AS rcsi, snapshot_isolation_state AS snap FROM sys.databases WHERE name = DB_NAME()',
    { type: QueryTypes.SELECT },
  );
  expect(row.rcsi).toBe(true);
  expect(row.snap).toBe(1);
});

test('every table with a TenantId column (plus Tenant) has filter + 2 block predicates', async () => {
  const rows = await sequelize.query(
    `SELECT SCHEMA_NAME(t.schema_id) + N'.' + t.name AS tableName,
            SUM(CASE WHEN sp.predicate_type_desc = 'FILTER' THEN 1 ELSE 0 END) AS filters,
            SUM(CASE WHEN sp.operation_desc IN ('AFTER INSERT', 'AFTER UPDATE') THEN 1 ELSE 0 END) AS blocks
       FROM sys.tables t
       LEFT JOIN sys.security_predicates sp ON sp.target_object_id = t.object_id
      WHERE t.name = 'Tenant' OR EXISTS (SELECT 1 FROM sys.columns c WHERE c.object_id = t.object_id AND c.name = 'TenantId')
      GROUP BY t.schema_id, t.name`,
    { type: QueryTypes.SELECT },
  );
  expect(rows.length).toBeGreaterThanOrEqual(12);
  for (const r of rows)
    expect({ table: r.tableName, filters: r.filters, blocks: r.blocks }).toEqual({
      table: r.tableName,
      filters: 1,
      blocks: 2,
    });
});

test('sec.TenantPolicy is enabled', async () => {
  const [row] = await sequelize.query(
    "SELECT is_enabled AS enabled FROM sys.security_policies WHERE name = 'TenantPolicy'",
    { type: QueryTypes.SELECT },
  );
  expect(row.enabled).toBe(true);
});

test('down() refuses to drop a table holding rows', async () => {
  const qi = sequelize.getQueryInterface();
  const tenancy = list('migrations').find((m) => m.name.includes('tenancy'));
  await expect(tenancy.mod.down(qi)).rejects.toThrow(
    /Refusing to drop dbo\.(TenantSetting|TenantDomain|Tenant)/,
  );
});

describe('A1/A4.4: colour rules are replaced atomically, checked under Bypass', () => {
  const colour = list('migrations').find((m) => m.name.includes('tenant-colour-checks')).mod;
  const { runBypassed } = require('../src/migrationHelpers');
  let db; // own pool, as every describe block has (the db-settings block closes the shared one)
  beforeAll(() => {
    db = migratorSequelize();
  });
  afterAll(() => db.close());
  const def = async () =>
    (
      await db.query(
        "SELECT definition AS d FROM sys.check_constraints WHERE name = 'CK_Tenant_PrimaryColor'",
        {
          type: QueryTypes.SELECT,
        },
      )
    )[0]?.d;

  test('a bad row stops it before anything is dropped; once fixed, the binary rule is back', async () => {
    const qi = db.getQueryInterface();
    // An old, looser rule plus a row the binary rule refuses (as on a database that predates R26).
    await runBypassed(
      qi,
      `ALTER TABLE dbo.Tenant DROP CONSTRAINT CK_Tenant_PrimaryColor;
  ALTER TABLE dbo.Tenant ADD CONSTRAINT CK_Tenant_PrimaryColor CHECK (PrimaryColor IS NULL OR LEN(PrimaryColor) = 7);
  INSERT INTO dbo.Tenant (Code, Name, PrimaryColor) VALUES (N't-colour-check', N'Colour test', '#GGGGGG');`,
    );
    try {
      await expect(colour.up(qi)).rejects.toThrow(
        /1 row\(s\) in dbo\.Tenant break the new rule CK_Tenant_PrimaryColor/,
      );
      expect(await def()).toMatch(/len\(\[PrimaryColor\]\)=\(7\)/i); // old rule untouched
      // The Bypass key never outlives the helper: the hidden row stays hidden afterwards.
      const [seen] = await db.query("SELECT COUNT(*) AS n FROM dbo.Tenant WHERE Code = N't-colour-check'", {
        type: QueryTypes.SELECT,
      });
      expect(seen.n).toBe(0);
    } finally {
      await runBypassed(qi, "DELETE FROM dbo.Tenant WHERE Code = N't-colour-check';");
    }
    await colour.up(qi);
    expect(await def()).toMatch(/Latin1_General_BIN2/);
  });
});

describe('A4.5 / A4.17 / A4.18: helpers and re-runs with data present', () => {
  const h = require('../src/migrationHelpers');
  let db;
  beforeAll(() => {
    db = migratorSequelize();
  });
  afterAll(() => db.close());
  const PROBE = `CREATE TABLE dbo.ZzRlsProbe (
    Id INT IDENTITY(1,1) NOT NULL,
    TenantId INT NOT NULL,
    CONSTRAINT PK_ZzRlsProbe PRIMARY KEY (Id),
    CONSTRAINT FK_ZzRlsProbe_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id)
  );`;
  const predicates = async () =>
    (
      await db.query(
        "SELECT COUNT(*) AS n FROM sys.security_predicates WHERE target_object_id = OBJECT_ID(N'dbo.ZzRlsProbe')",
        { type: QueryTypes.SELECT },
      )
    )[0].n;

  test('createTenantTable: the table arrives with its filter and both block predicates; down refuses rows', async () => {
    const qi = db.getQueryInterface();
    await h.createTenantTable(qi, 'dbo.ZzRlsProbe', PROBE);
    await h.createTenantTable(qi, 'dbo.ZzRlsProbe', PROBE); // re-run: nothing to do
    expect(await predicates()).toBe(3);
    // Its own tenant, so the probe row exists on a fresh database too.
    await h.runBypassed(
      qi,
      "IF NOT EXISTS (SELECT 1 FROM dbo.Tenant WHERE Code = 'zz-rls-probe') INSERT INTO dbo.Tenant (Code, Name) VALUES ('zz-rls-probe', N'Probe'); INSERT INTO dbo.ZzRlsProbe (TenantId) SELECT Id FROM dbo.Tenant WHERE Code = 'zz-rls-probe';",
    );
    await expect(h.dropTablesIfEmpty(qi, ['dbo.ZzRlsProbe'])).rejects.toThrow(
      /Refusing to drop dbo\.ZzRlsProbe/,
    );
    await h.runBypassed(qi, 'DELETE FROM dbo.ZzRlsProbe;');
    await h.dropTablesIfEmpty(qi, ['dbo.ZzRlsProbe']);
    expect(await h.tableExists(qi, 'dbo.ZzRlsProbe')).toBe(false);
    await h.runBypassed(qi, "DELETE FROM dbo.Tenant WHERE Code = 'zz-rls-probe';");
  });

  test('every migration re-runs cleanly on a database holding tenant data', async () => {
    const { createTenant } = require('../../../scripts/integration/fixtures');
    const { initDb, closeDb } = require('@cbp/db');
    const { testEnv } = require('../../../scripts/integration/migrator');
    initDb(testEnv(), { logger: { info() {}, warn() {}, error() {}, debug() {} } });
    try {
      await createTenant('rerun');
    } finally {
      await closeDb();
    }
    const qi = db.getQueryInterface();
    for (const m of list('migrations')) await m.mod.up(qi, Sequelize);
  });
});

describe('D99: the create permission', () => {
  const mig = list('migrations').find((m) => m.name.includes('create-permission')).mod;
  const { runBypassed, columnExists } = require('../src/migrationHelpers');
  let db;
  beforeAll(() => {
    db = migratorSequelize();
  });
  afterAll(() => db.close());

  test('existing roles that could edit can create; a re-run grants nothing; down refuses to lose data', async () => {
    const qi = db.getQueryInterface();
    const SEEN = `(SELECT STRING_AGG(CONCAT(p.Module, ':', p.CanCreate), ',') WITHIN GROUP (ORDER BY p.Module)
       FROM dbo.RolePermission p JOIN dbo.Role r ON r.TenantId = p.TenantId AND r.Id = p.RoleId
       JOIN dbo.Tenant t ON t.Id = r.TenantId WHERE t.Code = 'zz-create-perm')`;
    const expectGrid = (grid) =>
      runBypassed(
        qi,
        `DECLARE @seen NVARCHAR(400) = ${SEEN}; IF ISNULL(@seen, '') <> '${grid}' THROW 50009, @seen, 1;`,
      );
    const cleanup = `DELETE p FROM dbo.RolePermission p JOIN dbo.Tenant t ON t.Id = p.TenantId WHERE t.Code = 'zz-create-perm';
  DELETE r FROM dbo.Role r JOIN dbo.Tenant t ON t.Id = r.TenantId WHERE t.Code = 'zz-create-perm';
  DELETE FROM dbo.Tenant WHERE Code = 'zz-create-perm';`;
    // The table as it was before this migration, holding one role: edit, read only, edit without read.
    await runBypassed(
      qi,
      `${cleanup}
  ALTER TABLE dbo.RolePermission DROP CONSTRAINT CK_RolePermission_CanCreate, DF_RolePermission_CanCreate;
  ALTER TABLE dbo.RolePermission DROP COLUMN CanCreate;
  INSERT INTO dbo.Tenant (Code, Name) VALUES ('zz-create-perm', N'Create permission');
  INSERT INTO dbo.Role (TenantId, Name) SELECT Id, 'keeper' FROM dbo.Tenant WHERE Code = 'zz-create-perm';
  INSERT INTO dbo.RolePermission (TenantId, RoleId, Module, CanRead, CanEdit)
    SELECT r.TenantId, r.Id, v.Module, v.CanRead, v.CanEdit
      FROM dbo.Role r JOIN dbo.Tenant t ON t.Id = r.TenantId
     CROSS JOIN (VALUES ('Movies', 1, 1), ('Screens', 1, 0), ('Tax', 0, 1)) v (Module, CanRead, CanEdit)
     WHERE t.Code = 'zz-create-perm';`,
    );
    try {
      await mig.up(qi);
      await expectGrid('Movies:1,Screens:0,Tax:0');
      await runBypassed(
        qi,
        "UPDATE p SET CanCreate = 0 FROM dbo.RolePermission p JOIN dbo.Tenant t ON t.Id = p.TenantId WHERE t.Code = 'zz-create-perm';",
      );
      await mig.up(qi); // taken away by an admin: a re-run must not give it back
      await expectGrid('Movies:0,Screens:0,Tax:0');
      await expect(mig.down(qi)).rejects.toThrow(/Refusing to drop dbo\.RolePermission\.CanCreate/);
      expect(await columnExists(qi, 'dbo.RolePermission', 'CanCreate')).toBe(true);
    } finally {
      try {
        await runBypassed(qi, cleanup);
      } finally {
        await mig.up(qi); // guarded: only when the column is missing
      }
    }
  });
});

describe('D144: several GSTINs of one company in a state', () => {
  const mig = list('migrations').find((m) => m.name.includes('two-gstins')).mod;
  const { runBypassed, objectExists } = require('../src/migrationHelpers');
  let db;
  beforeAll(() => {
    db = migratorSequelize();
  });
  afterAll(() => db.close());

  const CODE = 'zz-two-gstins';
  const cleanup = ['CompanyGst', 'Company']
    .map((t) => `DELETE x FROM dbo.${t} x JOIN dbo.Tenant t ON t.Id = x.TenantId WHERE t.Code = '${CODE}';`)
    .concat(`DELETE FROM dbo.Tenant WHERE Code = '${CODE}';`)
    .join('\n  ');
  /** GSTIN's last two characters:IsMain:is it as old as it was made */
  const expectRows = (rows) =>
    runBypassed(
      db.getQueryInterface(),
      `DECLARE @seen NVARCHAR(400) = (SELECT STRING_AGG(CONCAT(RIGHT(g.Gstin, 2), ':', g.IsMain, ':', IIF(g.UpdatedAtUtc = '2026-01-01', 1, 0)), ',') WITHIN GROUP (ORDER BY g.Gstin)
       FROM dbo.CompanyGst g JOIN dbo.Tenant t ON t.Id = g.TenantId WHERE t.Code = '${CODE}');
  IF ISNULL(@seen, '') <> '${rows}' THROW 50009, @seen, 1;`,
    );

  test('active GSTINs become main and nothing else changes; a re-run keeps what people chose since', async () => {
    const qi = db.getQueryInterface();
    // The table as it was before. Other test files may have left two GSTINs in a state, which the old rule refuses.
    await runBypassed(
      qi,
      `${cleanup}
  DELETE FROM dbo.CompanyGst WHERE IsMain = 0;
  DROP INDEX UQ_CompanyGst_TenantId_CompanyId_StateId_Main ON dbo.CompanyGst;
  DROP INDEX IX_CompanyGst_TenantId_CompanyId ON dbo.CompanyGst;
  ALTER TABLE dbo.CompanyGst DROP CONSTRAINT DF_CompanyGst_IsMain;
  ALTER TABLE dbo.CompanyGst DROP COLUMN IsMain;
  ALTER TABLE dbo.CompanyGst ADD CONSTRAINT UQ_CompanyGst_TenantId_CompanyId_StateId UNIQUE (TenantId, CompanyId, StateId);
  INSERT INTO dbo.Tenant (Code, Name) VALUES ('${CODE}', N'Two GSTINs');
  INSERT INTO dbo.Company (TenantId, Name, ShortName, CompanyType, Pan)
    SELECT Id, N'Two GSTINs', N'Two', 'LLP', 'AAPFU0939F' FROM dbo.Tenant WHERE Code = '${CODE}';
  INSERT INTO dbo.CompanyGst (TenantId, CompanyId, StateId, Gstin, RegistrationType, IsActive, UpdatedAtUtc)
    SELECT c.TenantId, c.Id, s.StateId, v.Gstin, 'REGULAR', v.IsActive, '2026-01-01'
      FROM dbo.Company c JOIN dbo.Tenant t ON t.Id = c.TenantId
     CROSS JOIN (VALUES ('27AAPFU0939F1ZA', 1, 1), ('29AAPFU0939F1ZB', 0, 2)) v (Gstin, IsActive, Nth)
      JOIN (SELECT StateId, ROW_NUMBER() OVER (ORDER BY StateId) AS Nth FROM Master.State) s ON s.Nth = v.Nth
     WHERE t.Code = '${CODE}';`,
    );
    try {
      await mig.up(qi);
      await expectRows('ZA:1:1,ZB:0:1');
      expect(await objectExists(qi, 'dbo.UQ_CompanyGst_TenantId_CompanyId_StateId')).toBe(false);
      // A second active GSTIN in the first state, not the main one: a re-run must leave it so.
      await runBypassed(
        qi,
        `INSERT INTO dbo.CompanyGst (TenantId, CompanyId, StateId, Gstin, RegistrationType, UpdatedAtUtc)
    SELECT TenantId, CompanyId, StateId, '27AAPFU0939F2ZC', 'SEZ', '2026-01-01' FROM dbo.CompanyGst WHERE Gstin = '27AAPFU0939F1ZA';`,
      );
      await mig.up(qi);
      await expectRows('ZA:1:1,ZC:0:1,ZB:0:1');
      await expect(mig.down(qi)).rejects.toThrow(/refuses to drop dbo\.CompanyGst\.IsMain/);
    } finally {
      await mig.up(qi);
      await runBypassed(qi, cleanup);
    }
  });
});

describe('D100: the client’s geography tables', () => {
  const mig = list('migrations').find((m) => m.name.includes('client-geography')).mod;
  const first = list('migrations').find((m) => m.name.includes('040902-global-masters')).mod;
  const NAMES = ['Currency', 'TimeZone', 'Country', 'State', 'City'];
  const h = require('../src/migrationHelpers');
  let db;
  beforeAll(() => {
    db = migratorSequelize();
  });
  afterAll(() => db.close());
  const one = async (sql) => (await db.query(sql, { type: QueryTypes.SELECT }))[0];
  const oldTables = async () => {
    const there = await Promise.all(NAMES.map((n) => h.tableExists(db.getQueryInterface(), `dbo.${n}`)));
    return NAMES.filter((_, i) => there[i]);
  };
  // Drops what a failed assertion left, so later test files see the finished schema.
  afterEach(async () => {
    const qi = db.getQueryInterface();
    if (await h.tableExists(qi, 'dbo.Currency')) await h.run(qi, 'DELETE FROM dbo.Currency;');
    await mig.up(qi);
  });

  test('a re-run of the first migration leaves empty old tables; this one removes them', async () => {
    const qi = db.getQueryInterface();
    await first.up(qi);
    expect(await oldTables()).toEqual(NAMES);
    await mig.up(qi);
    expect(await oldTables()).toEqual([]);
  });

  test('a re-run that stopped half-way is cleaned up too', async () => {
    const qi = db.getQueryInterface();
    await first.up(qi);
    await h.run(qi, 'DROP TABLE dbo.City;');
    await mig.up(qi);
    expect(await oldTables()).toEqual([]);
  });

  test('a new row is numbered from 1,000,000, clear of the client’s ids', async () => {
    const [row] = await db.query(
      "INSERT INTO Master.Currency (CurrencyCode, CurrencyName, CurrencySymbol) OUTPUT INSERTED.CurrencyId AS id VALUES ('ZZY', N'Numbering test', N'Z');",
      { type: QueryTypes.SELECT },
    );
    await h.run(db.getQueryInterface(), "DELETE FROM Master.Currency WHERE CurrencyCode = 'ZZY';");
    expect(row.id).toBeGreaterThanOrEqual(1000000);
  });

  test('it refuses, dropping nothing, when an old table holds a row', async () => {
    const qi = db.getQueryInterface();
    await first.up(qi);
    await h.run(qi, "INSERT INTO dbo.Currency (Code, Name, Symbol) VALUES ('ZZZ', N'Stray', N'Z');");
    await expect(mig.up(qi)).rejects.toThrow(/dbo\.Currency holds rows, but Master\.Currency replaced it/);
    expect(await oldTables()).toEqual(NAMES);
  });

  test('every key to the five tables points at Master, under its old name, and is trusted', async () => {
    const KEYS = `SELECT COUNT(*) AS n, SUM(CAST(is_not_trusted AS INT)) AS untrusted FROM sys.foreign_keys
      WHERE OBJECT_SCHEMA_NAME(referenced_object_id) = N'Master' AND OBJECT_SCHEMA_NAME(parent_object_id) = N'dbo'`;
    const keysBefore = await one(KEYS);
    expect(keysBefore.n).toBeGreaterThanOrEqual(21);
    expect(keysBefore.untrusted).toBe(0);
    const names = (
      await db.query(
        "SELECT name FROM sys.foreign_keys WHERE OBJECT_SCHEMA_NAME(referenced_object_id) = N'Master' AND OBJECT_SCHEMA_NAME(parent_object_id) = N'dbo'",
        { type: QueryTypes.SELECT },
      )
    ).map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining(['FK_Cinema_StateCity', 'FK_Company_RegStateCity', 'FK_CensorRating_Country']),
    );
  });

  test('down() refuses', async () => {
    await expect(mig.down(db.getQueryInterface())).rejects.toThrow(/Refusing to undo client-geography/);
  });
});

// Last in the file: this test needs every other connection closed, so the shared pool is closed
// in this block's hook (not inside a test) and nothing after it uses the pool (A70).
describe('db-settings (runs last: closes the shared pool)', () => {
  beforeAll(async () => {
    await sequelize.close();
    sequelize = null;
  });

  test('db-settings fails fast, changing nothing, while another session is connected', async () => {
    // D43: NO_WAIT / LOCK_TIMEOUT do not bound the RCSI switch, so the migration bounds it
    // client-side. Needs this file's pool closed and no parallel test files (maxWorkers: 1).
    const mig = list('migrations').find((m) => m.name.includes('db-settings')).mod;
    const rcsi = async (s) =>
      (
        await s.query('SELECT is_read_committed_snapshot_on AS v FROM sys.databases WHERE name = DB_NAME()', {
          type: QueryTypes.SELECT,
        })
      )[0].v;
    const s = migratorSequelize();
    const holder = migratorSequelize();
    let failure;
    try {
      await s.query('ALTER DATABASE CURRENT SET READ_COMMITTED_SNAPSHOT OFF WITH NO_WAIT');
      await holder.query('SELECT 1');
      const started = Date.now();
      await expect(mig.up(s.getQueryInterface())).rejects.toThrow(/close every other connection/);
      expect(Date.now() - started).toBeLessThan(10000);
      expect(await rcsi(s)).toBe(false);
    } catch (err) {
      failure = err;
    }
    await holder.close();
    try {
      await mig.up(s.getQueryInterface()); // alone again: switches RCSI back on
    } catch (err) {
      // Loud: later test files in this run would otherwise test locking without RCSI. (An
      // earlier assertion failure, if any, is in `failure`; the restore error matters more.)
      throw new Error(`TEST DB LEFT WITH RCSI OFF: ${err.message}`, { cause: err });
    }
    if (failure) throw failure;
    expect(await rcsi(s)).toBe(true);
    await s.close();
  });
});

describe('D101: lists the client shares between all companies', () => {
  const find = (part) => list('migrations').find((m) => m.name.includes(part)).mod;
  const mig = find('client-shared-lists');
  const OLD = ['CinemaTier', 'CinemaRating', 'Region', 'FilmTerritory', 'PaymentMode'];
  const h = require('../src/migrationHelpers');
  let db;
  beforeAll(() => {
    db = migratorSequelize();
  });
  afterAll(() => db.close());
  const rows = (sql) => db.query(sql, { type: QueryTypes.SELECT });
  const oldTables = async () => {
    const there = await Promise.all(OLD.map((n) => h.tableExists(db.getQueryInterface(), `dbo.${n}`)));
    return OLD.filter((_, i) => there[i]);
  };
  const recreate = async () => {
    await find('041000-tenant-masters').up(db.getQueryInterface());
    await find('220900-scope-v2-masters').up(db.getQueryInterface());
  };
  // Drops what a failed assertion left, so later test files see the finished schema.
  afterEach(async () => {
    const qi = db.getQueryInterface();
    if (await h.tableExists(qi, 'dbo.PaymentMode')) await h.runBypassed(qi, 'DELETE FROM dbo.PaymentMode;');
    await mig.up(qi);
    await find('client-company-lists').up(qi); // 041000 recreates its two old tables too
  });

  test('a re-run of the earlier migrations is cleaned up, default tiers and ratings included', async () => {
    await recreate();
    expect(await oldTables()).toEqual(OLD);
    await mig.up(db.getQueryInterface());
    expect(await oldTables()).toEqual([]);
  });

  test('it refuses, dropping nothing, when an old table holds somebody’s row', async () => {
    const qi = db.getQueryInterface();
    await recreate();
    await h.runBypassed(
      qi,
      "INSERT INTO dbo.PaymentMode (TenantId, Name, Code, ModeType) SELECT TOP 1 Id, N'Stray', 'STRAY', 'ONLINE' FROM dbo.Tenant;",
    );
    await expect(mig.up(qi)).rejects.toThrow(/dbo\.PaymentMode holds rows/);
    expect(await oldTables()).toEqual(OLD);
  });

  test('the client’s rows are there with the client’s ids', async () => {
    const got =
      await rows(`SELECT 'tier' AS k, CinemaTierId AS id, CinemaTierCode AS c FROM Master.CinemaTier WHERE CinemaTierId < 1000000
      UNION ALL SELECT 'grade', CinemaGradeId, CinemaGradeCode FROM Master.CinemaGrade WHERE CinemaGradeId < 1000000
      UNION ALL SELECT 'territory', CinemaTerritoryId, CinemaTerritoryCode FROM Master.CinemaTerritory WHERE CinemaTerritoryId < 1000000
      UNION ALL SELECT 'film', FilmTerritoryId, FilmTerritoryCode FROM Master.FilmTerritory WHERE FilmTerritoryId < 1000000
      UNION ALL SELECT 'pay', PaymentModeId, PaymentModeCode FROM Master.PaymentMode WHERE PaymentModeId < 1000000 ORDER BY k, id`);
    const of = (k) =>
      got
        .filter((r) => r.k === k)
        .map((r) => `${r.id}:${r.c}`)
        .join(' ');
    expect(of('tier')).toBe('1:METRO 2:TIER1 3:TIER2 4:TIER3 5:TIER4');
    expect(of('grade')).toBe('1:A 2:A_PLUS 3:B 4:B_PLUS 5:C');
    expect(of('territory')).toBe('1:CENTRAL 2:EAST 3:NORTH 4:NORTHEAST 5:SOUTH 6:WEST');
    expect(of('film')).toBe(
      '1:AP 2:ASM 3:BIH 4:CI 5:CPB 6:DUP 7:EPU 8:IN 9:KL 10:MUM 11:MYS 12:NIZ 13:ODI 14:RAJ 15:TN 16:WB',
    );
    expect(of('pay')).toBe('1:BANKTRANSFER 2:CASH 3:CCARD 4:CHEQUE 5:DCARD 6:NETBANKING 7:UPI');
  });

  describe('converting a database that is in use', () => {
    // The old tables, keys and rows are rebuilt inside one transaction that is always rolled back.
    const USERS = [
      ['Cinema', 'CinemaTierId', 'FK_Cinema_CinemaTier', 'CinemaTier'],
      ['Cinema', 'CinemaRatingId', 'FK_Cinema_CinemaRating', 'CinemaRating'],
      ['Cinema', 'RegionId', 'FK_Cinema_Region', 'Region'],
      ['MovieDistributor', 'FilmTerritoryId', 'FK_MovieDistributor_FilmTerritory', 'FilmTerritory'],
      ['FilmTerritoryState', 'FilmTerritoryId', 'FK_FilmTerritoryState_FilmTerritory', 'FilmTerritory'],
    ];
    const NEW = ['CinemaTier', 'CinemaGrade', 'CinemaTerritory', 'FilmTerritory', 'PaymentMode'];
    const T = (code) => `(SELECT Id FROM dbo.Tenant WHERE Code = 'd101-${code}')`;
    // A company with one cinema, film and distributor. territories: [code, name].
    const company = (code, { rating, region, territories }) => `
      INSERT INTO dbo.Region (TenantId, Code, Name) VALUES (${T(code)}, '${region[0]}', N'${region[1]}');
      ${territories
        .map(
          ([c, n]) =>
            `INSERT INTO dbo.FilmTerritory (TenantId, Code, Name) VALUES (${T(code)}, '${c}', N'${n}');`,
        )
        .join('\n')}
      INSERT INTO dbo.Company (TenantId, Name, ShortName, CompanyType, Pan) VALUES (${T(code)}, N'Co', N'Co', 'OTHER', 'AAAAA0001A');
      INSERT INTO dbo.Cinema (TenantId, CompanyId, Code, Name, StateId, CityId, AddressLine1, TimeZoneId, CinemaTierId, CinemaRatingId, RegionId)
        SELECT TOP 1 ${T(code)}, (SELECT Id FROM dbo.Company WHERE TenantId = ${T(code)}), 'C1', N'Cinema', c.StateId, c.CityId, N'Road',
          (SELECT MIN(TimeZoneId) FROM Master.TimeZone),
          (SELECT Id FROM dbo.CinemaTier WHERE TenantId = ${T(code)} AND Code = 'TIER_1'),
          (SELECT Id FROM dbo.CinemaRating WHERE TenantId = ${T(code)} AND Code = '${rating}'),
          (SELECT Id FROM dbo.Region WHERE TenantId = ${T(code)}) FROM Master.City c ORDER BY c.CityId;
      INSERT INTO dbo.Movie (TenantId, Code, Title, DurationMinutes, CensorRatingId, ReleaseDate, FilmType)
        SELECT ${T(code)}, 'M1', N'Film', 120, MIN(Id), '2026-01-01', 'OTHERS' FROM dbo.CensorRating;
      INSERT INTO dbo.Distributor (TenantId, Code, Name) VALUES (${T(code)}, 'D1', N'Dist');`;
    const terms = (
      code,
    ) => `INSERT INTO dbo.MovieDistributor (TenantId, MovieId, DistributorId, FilmTerritoryId, FromDate)
      SELECT f.TenantId, m.Id, d.Id, f.Id, DATEADD(DAY, f.Id, '2026-01-01') FROM dbo.FilmTerritory f
        JOIN dbo.Movie m ON m.TenantId = f.TenantId JOIN dbo.Distributor d ON d.TenantId = f.TenantId WHERE f.TenantId = ${T(code)};`;
    const states = (code) => `INSERT INTO dbo.FilmTerritoryState (TenantId, FilmTerritoryId, StateId)
      SELECT f.TenantId, f.Id, (SELECT MIN(StateId) FROM Master.State) FROM dbo.FilmTerritory f WHERE f.TenantId = ${T(code)};`;

    /** Runs the migration on the old tables holding `data`; `read` sees the result before the rollback. */
    async function convert(data, read = async () => {}) {
      const t = await db.transaction();
      const qi = { sequelize: { query: (s, o) => db.query(s, { ...o, transaction: t }) } };
      try {
        await h.runBypassed(
          qi,
          `DELETE FROM dbo.MovieShareTerm; DELETE FROM dbo.MovieDistributor; DELETE FROM dbo.FilmTerritoryState;
          UPDATE dbo.Cinema SET CinemaTierId = NULL, CinemaRatingId = NULL, RegionId = NULL;
          ${USERS.map(([table, , fk]) => `ALTER TABLE dbo.${table} DROP CONSTRAINT ${fk};`).join('\n')}
          ALTER TABLE dbo.Payment DROP CONSTRAINT FK_Payment_PaymentMode;
          ${NEW.map((n) => `DROP TABLE Master.${n};`).join('\n')}
          INSERT INTO dbo.Tenant (Code, Name) VALUES ('d101-a', N'D101 A'), ('d101-b', N'D101 B');`,
        );
        await find('041000-tenant-masters').up(qi);
        await find('220900-scope-v2-masters').up(qi);
        for (const [table, column, fk, old] of USERS)
          if (!(await h.objectExists(qi, fk)))
            await h.run(
              qi,
              `ALTER TABLE dbo.${table} ADD CONSTRAINT ${fk} FOREIGN KEY (TenantId, ${column}) REFERENCES dbo.${old} (TenantId, Id);`,
            );
        await h.runBypassed(qi, data);
        await mig.up(qi);
        await h.run(qi, "EXEC sp_set_session_context @key = N'Bypass', @value = 1;");
        await read((sql) => qi.sequelize.query(sql, { type: QueryTypes.SELECT }));
        await h.run(qi, "EXEC sp_set_session_context @key = N'Bypass', @value = NULL;");
      } finally {
        await t.rollback().catch(() => {}); // a refusal has already rolled back
      }
    }
    const A = { rating: 'A_PLUS', region: ['WEST', 'West zone'], territories: [['BOM', 'Mumbai']] };
    const B = { rating: 'C', region: ['NTH', 'North'], territories: [['MUM', 'Bombay circuit']] };

    // The rollback put everything back: the shared lists, and none of the old tables.
    afterEach(async () => {
      expect(await h.tableExists(db.getQueryInterface(), 'Master.PaymentMode')).toBe(true);
      expect(await oldTables()).toEqual([]);
    });

    test('every link moves to the client’s row, matched by code or by name', async () => {
      let got;
      await convert(
        company('a', A) + terms('a') + states('a') + company('b', B) + terms('b') + states('b'),
        async (q) => {
          got =
            await q(`SELECT t.Code AS tenant, ti.CinemaTierCode AS tier, g.CinemaGradeCode AS grade, r.CinemaTerritoryCode AS region,
              f.FilmTerritoryCode AS film, fs.FilmTerritoryCode AS states
            FROM dbo.Tenant t JOIN dbo.Cinema c ON c.TenantId = t.Id
            JOIN Master.CinemaTier ti ON ti.CinemaTierId = c.CinemaTierId
            JOIN Master.CinemaGrade g ON g.CinemaGradeId = c.CinemaRatingId
            JOIN Master.CinemaTerritory r ON r.CinemaTerritoryId = c.RegionId
            JOIN dbo.MovieDistributor md ON md.TenantId = t.Id JOIN Master.FilmTerritory f ON f.FilmTerritoryId = md.FilmTerritoryId
            JOIN dbo.FilmTerritoryState s ON s.TenantId = t.Id JOIN Master.FilmTerritory fs ON fs.FilmTerritoryId = s.FilmTerritoryId
            WHERE t.Code IN ('d101-a', 'd101-b') ORDER BY t.Code`);
        },
      );
      expect(got).toEqual([
        { tenant: 'd101-a', tier: 'TIER1', grade: 'A_PLUS', region: 'WEST', film: 'MUM', states: 'MUM' },
        { tenant: 'd101-b', tier: 'TIER1', grade: 'C', region: 'NORTH', film: 'MUM', states: 'MUM' },
      ]);
    });

    test('it refuses when a cinema has a rating the client does not list', async () => {
      await expect(convert(company('a', { ...A, rating: 'C_PLUS' }))).rejects.toThrow(
        /dbo\.Cinema\.CinemaRatingId uses rows of dbo\.CinemaRating that are not in the shared list/,
      );
    });

    test.each([
      ['MovieDistributor', terms],
      ['FilmTerritoryState', states],
    ])('it refuses to merge two territories of one company (%s)', async (table, links) => {
      const two = { ...A, territories: [...A.territories, ...B.territories] };
      await expect(convert(company('a', two) + links('a'))).rejects.toThrow(
        new RegExp(`dbo\\.${table}\\.FilmTerritoryId uses two rows of dbo\\.FilmTerritory`),
      );
    });
  });

  test('down() refuses', async () => {
    await expect(mig.down(db.getQueryInterface())).rejects.toThrow(/Refusing to undo client-shared-lists/);
  });
});

describe('D102: cinema types, sales channels, business hours and modules', () => {
  const find = (part) => list('migrations').find((m) => m.name.includes(part)).mod;
  const mig = find('client-company-lists');
  const OLD = ['CinemaType', 'SalesChannel'];
  const h = require('../src/migrationHelpers');
  let db;
  beforeAll(() => {
    db = migratorSequelize();
  });
  afterAll(() => db.close());
  const rows = (sql) => db.query(sql, { type: QueryTypes.SELECT });
  const oldTables = async () => {
    const there = await Promise.all(OLD.map((n) => h.tableExists(db.getQueryInterface(), `dbo.${n}`)));
    return OLD.filter((_, i) => there[i]);
  };
  const recreate = () => find('041000-tenant-masters').up(db.getQueryInterface());
  // Drops what a failed assertion left (041000 recreates the old tables of D101 too).
  afterEach(async () => {
    const qi = db.getQueryInterface();
    if (await h.tableExists(qi, 'dbo.CinemaType')) await h.runBypassed(qi, 'DELETE FROM dbo.CinemaType;');
    await mig.up(qi);
    await find('client-shared-lists').up(qi);
  });

  test('a re-run of the earlier migration is cleaned up', async () => {
    await recreate();
    expect(await oldTables()).toEqual(OLD);
    await mig.up(db.getQueryInterface());
    expect(await oldTables()).toEqual([]);
  });

  test('it refuses, dropping nothing, when an old table holds somebody’s row', async () => {
    const qi = db.getQueryInterface();
    await recreate();
    await h.runBypassed(
      qi,
      "INSERT INTO dbo.CinemaType (TenantId, Name, Code) SELECT TOP 1 Id, N'Stray', 'STRAY' FROM dbo.Tenant;",
    );
    await expect(mig.up(qi)).rejects.toThrow(/dbo\.CinemaType holds rows/);
    expect(await oldTables()).toEqual(OLD);
  });

  test('the client’s shared rows are there with the client’s ids', async () => {
    const got =
      await rows(`SELECT 'category' AS k, SalesChannelCategoryId AS id, CategoryCode AS c FROM Master.SalesChannelCategory
      UNION ALL SELECT 'hours', CinemaBusinessHoursId, BusinessHoursCode FROM Master.CinemaBusinessHours WHERE CinemaBusinessHoursId < 1000000
      UNION ALL SELECT 'module', ModuleId, ModuleCode FROM System.Module WHERE ModuleId < 1000000 ORDER BY k, id`);
    expect(got.map((r) => `${r.k} ${r.id}:${r.c}`)).toEqual([
      'category 1:OFFLINE',
      'category 2:ONLINE',
      'hours 1:BH0000',
      'hours 2:BH0600',
      'module 1:FNB',
      'module 2:TICKETING',
    ]);
  });

  test('a channel’s category must agree with its type', async () => {
    await expect(
      h.runBypassed(
        db.getQueryInterface(),
        "INSERT INTO Master.SalesChannel (TenantId, SalesChannelCategoryId, ChannelType, SalesChannelCode, SalesChannelName) SELECT TOP 1 Id, 1, 'ONLINE', 'MISMATCH', N'Mismatch' FROM dbo.Tenant;",
      ),
    ).rejects.toThrow(/FK_SalesChannel_SalesChannelCategory/);
  });

  describe('converting a database that is in use', () => {
    // The old tables, keys and rows are rebuilt inside one transaction that is always rolled back.
    const T = "(SELECT Id FROM dbo.Tenant WHERE Code = 'd102-a')";
    const channel = (code, name, type, system) =>
      `INSERT INTO dbo.SalesChannel (TenantId, Code, Name, ChannelType, IsSystem) VALUES (${T}, '${code}', N'${name}', '${type}', ${system});`;
    const type = (code, name) =>
      `INSERT INTO dbo.CinemaType (TenantId, Code, Name) VALUES (${T}, '${code}', N'${name}');`;
    const COMPANY = `
      ${type('MULTI-PLEX', 'Multiplex')}
      ${channel('POS', 'Box Office (POS)', 'OFFLINE', 1)}
      ${channel('KIOSK-1', 'Kiosk', 'ONLINE', 0)}
      INSERT INTO dbo.TenantSetting (TenantId, [Key], Value) VALUES (${T}, 'BUSINESS_DAY_START_HOUR', '13');
      INSERT INTO dbo.Company (TenantId, Name, ShortName, CompanyType, Pan) VALUES (${T}, N'Co', N'Co', 'OTHER', 'AAAAA0001A');
      INSERT INTO dbo.Cinema (TenantId, CompanyId, Code, Name, StateId, CityId, AddressLine1, TimeZoneId, CinemaTypeId, BusinessDayStartHour)
        SELECT TOP 1 ${T}, (SELECT Id FROM dbo.Company WHERE TenantId = ${T}), 'C1', N'Cinema', c.StateId, c.CityId, N'Road',
          (SELECT MIN(TimeZoneId) FROM Master.TimeZone), (SELECT Id FROM dbo.CinemaType WHERE TenantId = ${T}), 5
          FROM Master.City c ORDER BY c.CityId;
      INSERT INTO dbo.Movie (TenantId, Code, Title, DurationMinutes, CensorRatingId, ReleaseDate, FilmType)
        SELECT ${T}, 'M1', N'Film', 120, MIN(Id), '2026-01-01', 'OTHERS' FROM dbo.CensorRating;
      INSERT INTO dbo.MovieSalesChannel (TenantId, MovieId, SalesChannelId, IsAllowed)
        SELECT m.TenantId, m.Id, s.Id, 0 FROM dbo.Movie m JOIN dbo.SalesChannel s ON s.TenantId = m.TenantId
         WHERE m.TenantId = ${T} AND s.Code = 'POS';`;

    async function convert(data, read = async () => {}) {
      const t = await db.transaction();
      const qi = { sequelize: { query: (s, o) => db.query(s, { ...o, transaction: t }) } };
      const KEYS = [
        ['Cinema', 'CinemaTypeId', 'FK_Cinema_CinemaType', 'CinemaType'],
        ['OnlineSeatRule', 'SalesChannelId', 'FK_OnlineSeatRule_SalesChannel', 'SalesChannel'],
        ['MovieSalesChannel', 'SalesChannelId', 'FK_MovieSalesChannel_SalesChannel', 'SalesChannel'],
      ];
      try {
        await h.runBypassed(
          qi,
          `UPDATE dbo.ShowSeat SET Status = 'AVAILABLE', HoldId = NULL, HoldExpiresAtUtc = NULL, BookingId = NULL WHERE Status <> 'AVAILABLE';
          DELETE FROM dbo.EmailOutbox; DELETE FROM dbo.Refund; DELETE FROM dbo.Payment;
          DELETE FROM dbo.BookingSeat; DELETE FROM dbo.Booking; DELETE FROM dbo.SeatHoldQuota; DELETE FROM dbo.SeatHoldSeat; DELETE FROM dbo.SeatHold;
          DELETE FROM dbo.PartnerCinema; DELETE FROM dbo.Partner;
          DELETE FROM dbo.ShowOnlineQuota; DELETE FROM dbo.ShowSalesChannel; DELETE FROM dbo.OnlineSeatRule; DELETE FROM dbo.MovieSalesChannel; UPDATE dbo.Cinema SET CinemaTypeId = NULL;
          ${KEYS.map(([table, , fk]) => `ALTER TABLE dbo.${table} DROP CONSTRAINT ${fk};`).join('\n')}
          ALTER TABLE dbo.Cinema DROP CONSTRAINT FK_Cinema_CinemaBusinessHours;
          DROP INDEX IX_Cinema_CinemaBusinessHoursId ON dbo.Cinema;
          ALTER TABLE dbo.Cinema DROP COLUMN CinemaBusinessHoursId;
          DROP TABLE Master.CinemaBusinessHours;
          DELETE FROM Master.SalesChannel; DELETE FROM Master.CinemaType;
          INSERT INTO dbo.Tenant (Code, Name) VALUES ('d102-a', N'D102 A');`,
        );
        await find('041000-tenant-masters').up(qi);
        for (const [table, column, fk, old] of KEYS)
          if (!(await h.objectExists(qi, fk)))
            await h.run(
              qi,
              `ALTER TABLE dbo.${table} ADD CONSTRAINT ${fk} FOREIGN KEY (TenantId, ${column}) REFERENCES dbo.${old} (TenantId, Id);`,
            );
        await h.runBypassed(qi, data);
        await mig.up(qi);
        await h.run(qi, "EXEC sp_set_session_context @key = N'Bypass', @value = 1;");
        await read((sql) => qi.sequelize.query(sql, { type: QueryTypes.SELECT }));
        await h.run(qi, "EXEC sp_set_session_context @key = N'Bypass', @value = NULL;");
      } finally {
        await t.rollback().catch(() => {}); // a refusal has already rolled back
      }
    }

    // The rollback put everything back.
    afterEach(async () => {
      expect(await h.tableExists(db.getQueryInterface(), 'Master.CinemaBusinessHours')).toBe(true);
      expect(await oldTables()).toEqual([]);
    });

    test('rows and links are kept, codes take the client’s form, and every hour in use has its row', async () => {
      let got;
      await convert(COMPANY, async (q) => {
        got = {
          cinema:
            await q(`SELECT t.CinemaTypeCode AS type, h.BusinessHoursCode AS hours, h.BusinessHoursName AS name
            FROM dbo.Cinema c JOIN Master.CinemaType t ON t.TenantId = c.TenantId AND t.CinemaTypeId = c.CinemaTypeId
            JOIN Master.CinemaBusinessHours h ON h.CinemaBusinessHoursId = c.CinemaBusinessHoursId WHERE c.TenantId = ${T}`),
          types: await q(
            `SELECT CinemaTypeCode AS c FROM Master.CinemaType WHERE TenantId = ${T} ORDER BY CinemaTypeCode`,
          ),
          channels:
            await q(`SELECT s.SalesChannelCode AS code, s.SalesChannelName AS name, s.SalesChannelCategoryId AS category,
              s.AllowedModules AS modules, m.IsAllowed AS film FROM Master.SalesChannel s
              LEFT JOIN dbo.MovieSalesChannel m ON m.TenantId = s.TenantId AND m.SalesChannelId = s.SalesChannelId
             WHERE s.TenantId = ${T} ORDER BY s.SalesChannelCode`),
          afternoon: await q(
            "SELECT BusinessHoursName AS name FROM Master.CinemaBusinessHours WHERE BusinessHoursCode = 'BH1300'",
          ),
        };
      });
      expect(got).toEqual({
        cinema: [{ type: 'MULTI_PLEX', hours: 'BH0500', name: '05 AM to 05 AM' }],
        // The company's own Multiplex stays; the client's row of the same name is not added beside it.
        types: ['DOME', 'DRIVEIN', 'MINI', 'MULTI_PLEX', 'SINGLE'].map((c) => ({ c })),
        channels: [
          { code: 'BOXOFFICEPOS', name: 'BoxOfficePOS', category: 1, modules: '["TICKETING"]', film: false },
          { code: 'KIOSK_1', name: 'Kiosk', category: 2, modules: '["TICKETING","FNB"]', film: null },
        ],
        afternoon: [{ name: '01 PM to 01 PM' }],
      });
    });

    test('it refuses when two codes of one company would become the same', async () => {
      await expect(convert(type('A-B', 'One') + type('A_B', 'Two'))).rejects.toThrow(
        /Two rows of one company in dbo\.CinemaType/,
      );
    });
  });

  test('down() refuses', async () => {
    await expect(mig.down(db.getQueryInterface())).rejects.toThrow(/Refusing to undo client-company-lists/);
  });
});
