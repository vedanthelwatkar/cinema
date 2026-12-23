'use strict';
// F6: no table slips in without tenant isolation. Every table, in any schema, is either on the explicit
// global list below (platform master data: one copy for every tenant) or is tenant-owned:
// TenantId NOT NULL with the three RLS predicates (filter, block after insert, block after
// update) calling sec.fn_tenant_predicate on that column. The tables whose TenantId is nullable because they also hold platform
// rows (D15) are named here too. Adding a table means adding it to one of these lists, on purpose.
// Read from the catalog as the migration login (the app login can't see security predicates).
const { QueryTypes } = require('sequelize');
const { migratorSequelize } = require('../../../scripts/integration/migrator');

/** Platform master data: no TenantId, no RLS (docs/database.md → platform masters). */
const GLOBAL = [
  'Bank',
  'CensorRating',
  'FilmIndustry',
  'Genre',
  'Language',
  'Master.CinemaBusinessHours',
  'Master.CinemaGrade',
  'Master.CinemaTerritory',
  'Master.CinemaTier',
  'Master.City',
  'Master.CityDistrictMapping',
  'Master.Country',
  'Master.Currency',
  'Master.District',
  'Master.FilmTerritory',
  'Master.PaymentMode',
  'Master.PostalArea',
  'Master.PostalAreaMapping',
  'Master.PostalCode',
  'Master.SalesChannelCategory',
  'Master.State',
  'Master.TimeZone',
  'Master.Village',
  'Master.VillagePostalCodeMapping',
  'MovieFormat',
  'PaymentGateway',
  'ProjectionType',
  'SoundFormat',
  'State_Tax_Master',
  'System.Module',
  'UnitOfMeasure',
];
/** Only where sequelize-cli ran (CI, npm run pipe): its own bookkeeping. */
const OPTIONAL_GLOBAL = ['SequelizeMeta'];
/** The tenant row itself: RLS on its Id. */
const TENANT_BY_ID = ['Tenant'];
/** D15: identity tables that also hold platform rows (TenantId NULL); RLS still applies. */
const NULLABLE_TENANT = ['AuditLog', 'EmailOutbox', 'PasswordResetToken', 'RefreshToken', 'User'];
const PREDICATES = 'BLOCK:AFTER INSERT,BLOCK:AFTER UPDATE,FILTER';

const CATALOG_SQL = `
SELECT CASE WHEN s.name = N'dbo' THEN t.name ELSE s.name + N'.' + t.name END AS name,
       c.is_nullable AS nullable,
       (SELECT STRING_AGG(p.predicate_type_desc + ISNULL(N':' + p.operation_desc, N''), N',')
               WITHIN GROUP (ORDER BY p.predicate_type_desc, p.operation_desc)
          FROM sys.security_predicates p
          JOIN sys.security_policies sp ON sp.object_id = p.object_id AND sp.is_enabled = 1
         WHERE p.target_object_id = t.object_id) AS predicates,
       (SELECT COUNT(*) FROM sys.security_predicates p
          JOIN sys.security_policies sp ON sp.object_id = p.object_id AND sp.is_enabled = 1
         WHERE p.target_object_id = t.object_id
           AND p.predicate_definition = :definition) AS onColumn
  FROM sys.tables t
  JOIN sys.schemas s ON s.schema_id = t.schema_id
  LEFT JOIN sys.columns c ON c.object_id = t.object_id AND c.name = N'TenantId'
 ORDER BY s.name, t.name;`;

let sequelize;
let tables;
const read = (column) =>
  sequelize.query(CATALOG_SQL, {
    replacements: { definition: `([sec].[fn_tenant_predicate]([${column}]))` },
    type: QueryTypes.SELECT,
  });

beforeAll(async () => {
  sequelize = migratorSequelize();
  tables = new Map((await read('TenantId')).map((t) => [t.name, t]));
});
afterAll(() => sequelize.close());

test('the lists name real tables, once each', () => {
  const named = [...GLOBAL, ...TENANT_BY_ID, ...NULLABLE_TENANT];
  expect(new Set(named).size).toBe(named.length);
  expect(named.filter((n) => !tables.has(n))).toEqual([]);
});

test('global tables have no TenantId and no RLS', () => {
  const wrong = [...GLOBAL, ...OPTIONAL_GLOBAL]
    .filter((n) => tables.has(n))
    .map((n) => tables.get(n))
    .filter((t) => t.nullable !== null || t.predicates !== null)
    .map((t) => t.name);
  expect(wrong).toEqual([]);
});

test('every other table has TenantId NOT NULL and the three predicates on it', () => {
  const special = new Set([...GLOBAL, ...OPTIONAL_GLOBAL, ...TENANT_BY_ID, ...NULLABLE_TENANT]);
  const problems = [...tables.values()]
    .filter((t) => !special.has(t.name))
    .map((t) => {
      if (t.nullable === null)
        return `${t.name}: no TenantId (tenant-owned? add it; platform data? list it as global)`;
      if (t.nullable) return `${t.name}: TenantId is nullable`;
      if (t.predicates !== PREDICATES) return `${t.name}: RLS predicates are ${t.predicates || 'missing'}`;
      if (Number(t.onColumn) !== 3) return `${t.name}: a predicate is not sec.fn_tenant_predicate(TenantId)`;
      return null;
    })
    .filter(Boolean);
  expect(problems).toEqual([]);
  // Sanity: the check saw the tenant tables, not an empty catalog.
  expect(tables.size - special.size).toBeGreaterThan(40);
});

test('the nullable identity tables keep TenantId nullable with all three predicates (D15)', () => {
  for (const n of NULLABLE_TENANT) {
    const t = tables.get(n);
    expect([n, t.nullable, t.predicates, Number(t.onColumn)]).toEqual([n, true, PREDICATES, 3]);
  }
});

test('Tenant is filtered on its own Id', async () => {
  const [t] = (await read('Id')).filter((r) => r.name === 'Tenant');
  expect([t.nullable, t.predicates, Number(t.onColumn)]).toEqual([null, PREDICATES, 3]);
});
