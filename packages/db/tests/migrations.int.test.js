'use strict';
// 6. Every migration (and seeder) runs twice cleanly; the RLS policy covers every tenant table.
const { Sequelize, QueryTypes } = require('sequelize');
const { migratorSequelize, list } = require('../../../scripts/integration/migrator');

let sequelize;
beforeAll(() => {
  sequelize = migratorSequelize();
});
afterAll(() => sequelize.close());

const count = async (sql) => (await sequelize.query(sql, { type: QueryTypes.SELECT }))[0].n;

test.each(list('migrations').map((m) => [m.name, m.mod]))('%s runs twice cleanly', async (name, mod) => {
  const qi = sequelize.getQueryInterface();
  await mod.up(qi, Sequelize);
  await mod.up(qi, Sequelize);
});

test('seeders run twice without duplicating rows', async () => {
  const qi = sequelize.getQueryInterface();
  const before = await count('SELECT COUNT(*) AS n FROM dbo.City');
  for (const s of list('seeders')) await s.mod.up(qi, Sequelize);
  for (const s of list('seeders')) await s.mod.up(qi, Sequelize);
  expect(await count('SELECT COUNT(*) AS n FROM dbo.City')).toBe(before);
  expect(
    await count(
      "SELECT COUNT(*) AS n FROM dbo.State s JOIN dbo.Country c ON c.Id = s.CountryId WHERE c.Iso2 = 'IN'",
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
    `SELECT t.name AS tableName,
            SUM(CASE WHEN sp.predicate_type_desc = 'FILTER' THEN 1 ELSE 0 END) AS filters,
            SUM(CASE WHEN sp.operation_desc IN ('AFTER INSERT', 'AFTER UPDATE') THEN 1 ELSE 0 END) AS blocks
       FROM sys.tables t
       LEFT JOIN sys.security_predicates sp ON sp.target_object_id = t.object_id
      WHERE t.name = 'Tenant' OR EXISTS (SELECT 1 FROM sys.columns c WHERE c.object_id = t.object_id AND c.name = 'TenantId')
      GROUP BY t.name`,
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
