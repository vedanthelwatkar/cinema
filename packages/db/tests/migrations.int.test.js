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
