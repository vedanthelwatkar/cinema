'use strict';
// A38 / A4.22 / R27: every model matches its table. Every model attribute is a column of a
// compatible type, nullability and length, and every column is a model attribute (except the
// computed keys listed below). A model missing RowVersion would make a future "CAS" silently not
// one; a missing audited column is silently dropped on write.
const { Sequelize, QueryTypes } = require('sequelize');
const { defineModels } = require('../src/models');
const { migratorSequelize } = require('../../../scripts/integration/migrator');

// Columns deliberately absent from the models.
const NOT_IN_MODEL = new Set([
  'User.TenantKey',
  'RefreshToken.TenantKey',
  'PasswordResetToken.TenantKey',
  // D102: the client's API credentials. No code reads or writes them until the partner API is built.
  'SalesChannel.Username',
  'SalesChannel.PasswordHash',
  'SalesChannel.LicenseKeyHash',
  'SalesChannel.LicenseValidFrom',
  'SalesChannel.LicenseValidTo',
  'SalesChannel.RequireIPAllowlist',
  'SalesChannel.AllowedIPRanges',
  'SalesChannel.IsAPIEnabled',
]);
// Tables no code reads: SalesChannelCategory is two fixed rows behind a foreign key (D102).
const NO_MODEL = new Set(['SequelizeMeta', 'Master.SalesChannelCategory', 'State_Tax_Master']);

const FAMILY = {
  INTEGER: ['int'],
  BIGINT: ['bigint'],
  SMALLINT: ['smallint'],
  TINYINT: ['tinyint'],
  STRING: ['varchar', 'nvarchar', 'char', 'nchar'], // fixed-width codes bind as strings too; length checked
  CHAR: ['char', 'nchar'],
  TEXT: ['nvarchar', 'varchar'],
  BOOLEAN: ['bit'],
  BLOB: ['timestamp', 'varbinary'],
  UUID: ['uniqueidentifier'],
  DATEONLY: ['date'],
  DATETIME2: ['datetime2'],
  DATE: ['datetime2'], // Sequelize's own CreatedAtUtc/UpdatedAtUtc attributes (UTC Date values)
  DECIMAL: ['decimal'],
  TIME: ['time'],
};

let db;
let columns;
beforeAll(async () => {
  db = migratorSequelize();
  const rows = await db.query(
    `SELECT CASE WHEN SCHEMA_NAME(t.schema_id) = N'dbo' THEN t.name ELSE SCHEMA_NAME(t.schema_id) + N'.' + t.name END AS tbl, c.name AS col, ty.name AS type, c.max_length AS len, c.is_nullable AS nullable,
            c.is_computed AS computed
       FROM sys.columns c
       JOIN sys.tables t ON t.object_id = c.object_id
       JOIN sys.types ty ON ty.user_type_id = c.user_type_id
      WHERE t.is_ms_shipped = 0`,
    { type: QueryTypes.SELECT },
  );
  columns = new Map();
  for (const r of rows) {
    if (!columns.has(r.tbl)) columns.set(r.tbl, new Map());
    columns.get(r.tbl).set(r.col, r);
  }
});
afterAll(() => db && db.close());

/** 'Currency' in dbo, 'Master.Currency' elsewhere, as in the query above. */
const tableOf = (model) => {
  const t = model.getTableName();
  return typeof t === 'string' ? t : `${t.schema}.${t.tableName}`;
};

const models = defineModels(new Sequelize('db', 'u', 'p', { dialect: 'mssql', logging: false }));

test.each(Object.keys(models))('%s matches its table', (name) => {
  const model = models[name];
  const table = columns.get(tableOf(model));
  expect(table).toBeDefined();
  const problems = [];
  for (const [attr, def] of Object.entries(model.rawAttributes)) {
    const col = table.get(def.field || attr);
    if (!col) {
      problems.push(`${attr}: no such column`);
      continue;
    }
    const key = def.type.key;
    const family = FAMILY[key];
    if (!family) problems.push(`${attr}: unmapped type ${key}`);
    else if (!family.includes(col.type)) problems.push(`${attr}: model ${key}, column ${col.type}`);
    const chars = ['nvarchar', 'nchar'].includes(col.type) ? col.len / 2 : col.len;
    if (['STRING', 'CHAR'].includes(key) && def.type._length && col.len !== -1 && def.type._length !== chars)
      problems.push(`${attr}: model length ${def.type._length}, column ${chars}`);
    if (def.allowNull === false && col.nullable && !def.primaryKey)
      problems.push(`${attr}: column is nullable`);
  }
  for (const [col, c] of table) {
    const known = Object.entries(model.rawAttributes).some(([a, d]) => (d.field || a) === col);
    if (!known && !NOT_IN_MODEL.has(`${name}.${col}`))
      problems.push(`${col}: column missing from the model${c.computed ? ' (computed)' : ''}`);
  }
  expect(problems).toEqual([]);
});

test('every table has a model (or is listed as model-less)', () => {
  const modelTables = new Set(Object.values(models).map(tableOf));
  const without = [...columns.keys()].filter((t) => !modelTables.has(t) && !NO_MODEL.has(t));
  expect(without).toEqual([]);
});
