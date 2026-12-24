'use strict';
// Exports the live database schema (after `npm run db:migrate`) into:
//   db/schema.dbml          diagram source (dbdiagram.io / dbdocs), one Table per table, Refs for FKs
//   db/backup/schema.sql    full T-SQL DDL backup: schemas, functions, tables, keys, indexes,
//                           checks, foreign keys, the RLS security policy and the applied-migrations list
// Both files are generated: never edit them by hand. CI regenerates them after migrating a fresh
// database and fails if the committed copies differ.
//
// Connection: the migration login (DB_HOST, DB_PORT, DB_NAME, DB_MIGRATION_USER,
// DB_MIGRATION_PASSWORD, DB_ENCRYPT, DB_TRUST_SERVER_CERTIFICATE), from the environment or
// packages/db/.env, exactly like `npm run db:migrate`. Read-only: it runs SELECTs on the catalog only.
const fs = require('node:fs');
const path = require('node:path');
const { Sequelize, QueryTypes } = require('sequelize');

const root = path.resolve(__dirname, '..', '..');
const envFile = path.join(root, 'packages', 'db', '.env');
if (!process.env.DB_HOST && fs.existsSync(envFile)) process.loadEnvFile(envFile);
for (const k of ['DB_HOST', 'DB_NAME', 'DB_MIGRATION_USER', 'DB_MIGRATION_PASSWORD']) {
  if (!process.env[k]) {
    console.error(`Missing ${k}. Set the same variables as for npm run db:migrate.`);
    process.exit(1);
  }
}
const bool = (v, d) => (v === undefined ? d : /^(1|true|yes)$/i.test(v));

const sequelize = new Sequelize(
  process.env.DB_NAME,
  process.env.DB_MIGRATION_USER,
  process.env.DB_MIGRATION_PASSWORD,
  {
    dialect: 'mssql',
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 1433),
    logging: false,
    dialectOptions: {
      options: {
        encrypt: bool(process.env.DB_ENCRYPT, true),
        trustServerCertificate: bool(process.env.DB_TRUST_SERVER_CERTIFICATE, false),
      },
    },
  },
);
const q = (sql) => sequelize.query(sql, { type: QueryTypes.SELECT });

const br = (name) => `[${String(name).replace(/]/g, ']]')}]`;
// Names SQL Server generated itself (e.g. PK__SequelizeMeta__72E1…) differ in every database, so they
// are left out and SQL Server generates fresh ones on restore. Named constraints keep their names.
const named = (name, systemNamed) => (systemNamed ? '' : ` CONSTRAINT ${br(name)}`);
const full = (s, t) => `${br(s)}.${br(t)}`;
const byKey = (rows, key) =>
  rows.reduce((m, r) => (m.get(r[key]) || m.set(r[key], []).get(r[key])).push(r) && m, new Map());

// SQL Server stores defaults wrapped in parentheses, e.g. ((1)) or (sysutcdatetime()).
function unwrap(def) {
  let d = def.trim();
  while (/^\(.*\)$/s.test(d) && balanced(d.slice(1, -1))) d = d.slice(1, -1).trim();
  return d;
}
function balanced(s) {
  let n = 0;
  for (const ch of s) {
    if (ch === '(') n += 1;
    else if (ch === ')' && --n < 0) return false;
  }
  return n === 0;
}

function sqlType(c) {
  const t = c.type;
  if (t === 'timestamp') return 'ROWVERSION';
  if (['nvarchar', 'nchar'].includes(t))
    return `${t.toUpperCase()}(${c.max_length === -1 ? 'MAX' : c.max_length / 2})`;
  if (['varchar', 'char', 'varbinary', 'binary'].includes(t))
    return `${t.toUpperCase()}(${c.max_length === -1 ? 'MAX' : c.max_length})`;
  if (['decimal', 'numeric'].includes(t)) return `${t.toUpperCase()}(${c.precision},${c.scale})`;
  if (['datetime2', 'datetimeoffset', 'time'].includes(t)) return `${t.toUpperCase()}(${c.scale})`;
  return t.toUpperCase();
}

async function main() {
  const [db] =
    await q(`SELECT DB_NAME() AS name, collation_name AS collation, is_read_committed_snapshot_on AS rcsi,
                               snapshot_isolation_state AS si FROM sys.databases WHERE database_id = DB_ID()`);
  const tables = await q(`
    SELECT t.object_id AS id, s.name AS sch, t.name AS tbl, t.lock_escalation_desc AS escalation
      FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id
     WHERE t.is_ms_shipped = 0
     ORDER BY s.name, t.name`);
  const columns = byKey(
    await q(`
    SELECT c.object_id AS id, c.column_id AS ord, c.name, ty.name AS type, c.max_length, c.precision, c.scale,
           c.is_nullable, c.is_identity, CAST(ic.seed_value AS BIGINT) AS seed, CAST(ic.increment_value AS BIGINT) AS incr,
           c.collation_name AS collation, cc.definition AS computed, cc.is_persisted,
           dc.name AS default_name, dc.definition AS default_def, dc.is_system_named AS default_sysnamed
      FROM sys.columns c
      JOIN sys.types ty ON ty.user_type_id = c.user_type_id
      JOIN sys.tables t ON t.object_id = c.object_id AND t.is_ms_shipped = 0
      LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
      LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
      LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
     ORDER BY c.object_id, c.column_id`),
    'id',
  );
  const indexRows = await q(`
    SELECT i.object_id AS id, i.index_id AS ix, i.name, i.type_desc AS kind, i.is_unique, i.is_primary_key AS pk,
           i.is_unique_constraint AS uq, i.filter_definition AS filter, CAST(i.optimize_for_sequential_key AS INT) AS seqkey,
           c.name AS col, ic.key_ordinal AS ko, ic.is_descending_key AS descending, ic.is_included_column AS included,
           ic.index_column_id AS ico, kc.is_system_named AS sysnamed
      FROM sys.indexes i
      LEFT JOIN sys.key_constraints kc ON kc.parent_object_id = i.object_id AND kc.unique_index_id = i.index_id
      JOIN sys.tables t ON t.object_id = i.object_id AND t.is_ms_shipped = 0
      JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
      JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
     WHERE i.type > 0
     ORDER BY i.object_id, i.is_primary_key DESC, i.name, ic.is_included_column, ic.key_ordinal, ic.index_column_id`);
  const indexes = new Map();
  for (const r of indexRows) {
    const k = `${r.id}:${r.ix}`;
    if (!indexes.has(k)) indexes.set(k, { ...r, keys: [], includes: [] });
    const x = indexes.get(k);
    if (r.included) x.includes.push(r.col);
    else x.keys.push({ col: r.col, desc: r.descending });
  }
  const indexesByTable = byKey([...indexes.values()], 'id');
  const checks = byKey(
    await q(`SELECT cc.parent_object_id AS id, cc.name, cc.definition, cc.is_system_named AS sysnamed, COL_NAME(cc.parent_object_id, cc.parent_column_id) AS col
               FROM sys.check_constraints cc ORDER BY cc.parent_object_id, cc.name`),
    'id',
  );
  const fkRows = await q(`
    SELECT fk.object_id AS fid, fk.name, fk.parent_object_id AS id, ps.name AS psch, pt.name AS ptbl,
           rs.name AS rsch, rt.name AS rtbl, pc.name AS pcol, rc.name AS rcol, fkc.constraint_column_id AS ord,
           fk.is_system_named AS sysnamed, fk.delete_referential_action_desc AS on_delete, fk.update_referential_action_desc AS on_update
      FROM sys.foreign_keys fk
      JOIN sys.tables pt ON pt.object_id = fk.parent_object_id JOIN sys.schemas ps ON ps.schema_id = pt.schema_id
      JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
      JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
      JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
      JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
     ORDER BY ps.name, pt.name, fk.name, fkc.constraint_column_id`);
  const fks = new Map();
  for (const r of fkRows) {
    if (!fks.has(r.fid)) fks.set(r.fid, { ...r, pcols: [], rcols: [] });
    fks.get(r.fid).pcols.push(r.pcol);
    fks.get(r.fid).rcols.push(r.rcol);
  }
  const modules = await q(`
    SELECT s.name AS sch, o.name, o.type_desc AS kind, m.definition
      FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id
     WHERE o.is_ms_shipped = 0 ORDER BY s.name, o.name`);
  const userSchemas = await q(`
    SELECT DISTINCT s.name FROM sys.schemas s JOIN sys.objects o ON o.schema_id = s.schema_id
     WHERE o.is_ms_shipped = 0 AND s.name <> 'dbo' ORDER BY s.name`);
  const policies = await q(`
    SELECT s.name AS sch, p.name, p.is_enabled, p.is_schema_bound
      FROM sys.security_policies p JOIN sys.schemas s ON s.schema_id = p.schema_id ORDER BY s.name, p.name`);
  const predicates = await q(`
    SELECT ps.name AS psch, p.name AS policy, sp.predicate_type_desc AS ptype, sp.operation_desc AS op,
           sp.predicate_definition AS def, OBJECT_SCHEMA_NAME(sp.target_object_id) AS tsch, OBJECT_NAME(sp.target_object_id) AS ttbl
      FROM sys.security_predicates sp
      JOIN sys.security_policies p ON p.object_id = sp.object_id JOIN sys.schemas ps ON ps.schema_id = p.schema_id
     ORDER BY tsch, ttbl, sp.predicate_type_desc, sp.operation_desc`);
  const rlsTables = new Set(predicates.map((p) => `${p.tsch}.${p.ttbl}`));
  const hasMeta = tables.some((t) => t.sch === 'dbo' && t.tbl === 'SequelizeMeta');
  const migrations = hasMeta
    ? (await q('SELECT name FROM dbo.SequelizeMeta ORDER BY name')).map((r) => r.name)
    : [];
  await sequelize.close();

  const appTables = tables.filter((t) => t.tbl !== 'SequelizeMeta');

  // ── db/backup/schema.sql ──────────────────────────────────────────────────────────────
  const SEQ = ' WITH (OPTIMIZE_FOR_SEQUENTIAL_KEY = ON)';
  const out = [];
  const go = () => out.push('GO', '');
  out.push(
    '-- GENERATED by scripts/db/export-schema.js (npm run db:export). Do not edit by hand.',
    `-- Schema backup of the database after migrations ${migrations.at(-1) || '(none)'}.`,
    '-- Restore into an EMPTY database on SQL Server 2019+, as a login with DDL rights, with no other',
    '-- connections open (the first statements switch on snapshot isolation). Then run `npm run db:seed`',
    '-- for platform master data. Migrations already listed in SequelizeMeta below are skipped.',
    '',
    'SET ANSI_NULLS ON;',
    'SET QUOTED_IDENTIFIER ON;',
  );
  go();
  // The collation of the database the export ran on is not written: it differs between the CI
  // container and a local database and would make the file drift. The one to use is fixed (A4.3).
  out.push(
    '-- Database options (create the database with COLLATE Latin1_General_100_CI_AS: docs/database.md)',
  );
  if (db.rcsi) out.push('ALTER DATABASE CURRENT SET READ_COMMITTED_SNAPSHOT ON;');
  if (db.si) out.push('ALTER DATABASE CURRENT SET ALLOW_SNAPSHOT_ISOLATION ON;');
  go();
  for (const s of userSchemas) {
    // Quotes doubled: the name sits in an N'' literal, and the CREATE inside EXEC(N'…') (A107).
    const lit = (v) => String(v).replace(/'/g, "''");
    out.push(
      `IF SCHEMA_ID(N'${lit(s.name)}') IS NULL EXEC(N'CREATE SCHEMA ${lit(br(s.name))} AUTHORIZATION [dbo]');`,
    );
    go();
  }
  // Functions first (constraints and the RLS policy use them); triggers after their tables.
  const isTrigger = (m) => m.kind === 'SQL_TRIGGER';
  const pushModules = (list) => {
    for (const m of list) {
      // No comment line in front: SQL Server stores it as part of the module text.
      out.push(m.definition.trim());
      go();
    }
  };
  pushModules(modules.filter((m) => !isTrigger(m)));
  for (const t of tables) {
    const cols = columns.get(t.id) || [];
    const lines = cols.map((c) => {
      if (c.computed) return `  ${br(c.name)} AS ${c.computed}${c.is_persisted ? ' PERSISTED' : ''}`;
      let s = `  ${br(c.name)} ${sqlType(c)}`;
      if (c.collation && c.collation !== db.collation) s += ` COLLATE ${c.collation}`;
      if (c.is_identity) s += ` IDENTITY(${c.seed},${c.incr})`;
      s += c.is_nullable ? ' NULL' : ' NOT NULL';
      if (c.default_name) s += `${named(c.default_name, c.default_sysnamed)} DEFAULT ${c.default_def}`;
      return s;
    });
    for (const x of indexesByTable.get(t.id) || []) {
      if (!x.pk && !x.uq) continue;
      const keys = x.keys.map((k) => `${br(k.col)}${k.desc ? ' DESC' : ''}`).join(', ');
      const name = named(x.name, x.sysnamed).trimStart();
      lines.push(
        `  ${name ? `${name} ` : ''}${x.pk ? 'PRIMARY KEY' : 'UNIQUE'} ${x.kind} (${keys})${x.seqkey ? SEQ : ''}`,
      );
    }
    out.push(`CREATE TABLE ${full(t.sch, t.tbl)} (`, lines.join(',\n'), ');');
    if (t.escalation !== 'TABLE')
      out.push(`ALTER TABLE ${full(t.sch, t.tbl)} SET (LOCK_ESCALATION = ${t.escalation});`);
    for (const x of indexesByTable.get(t.id) || []) {
      if (x.pk || x.uq) continue;
      const keys = x.keys.map((k) => `${br(k.col)}${k.desc ? ' DESC' : ''}`).join(', ');
      let s = `CREATE ${x.is_unique ? 'UNIQUE ' : ''}${x.kind} INDEX ${br(x.name)} ON ${full(t.sch, t.tbl)} (${keys})`;
      if (x.includes.length) s += ` INCLUDE (${x.includes.map(br).join(', ')})`;
      // eslint-disable-next-line no-restricted-syntax -- DDL text written to db/backup/schema.sql, never executed here
      if (x.filter) s += ` WHERE ${x.filter}`;
      if (x.seqkey) s += SEQ;
      out.push(`${s};`);
    }
    for (const c of checks.get(t.id) || [])
      out.push(`ALTER TABLE ${full(t.sch, t.tbl)} ADD${named(c.name, c.sysnamed)} CHECK ${c.definition};`);
    go();
  }
  out.push('-- Foreign keys');
  for (const f of fks.values()) {
    let s = `ALTER TABLE ${full(f.psch, f.ptbl)} ADD${named(f.name, f.sysnamed)} FOREIGN KEY (${f.pcols.map(br).join(', ')}) REFERENCES ${full(f.rsch, f.rtbl)} (${f.rcols.map(br).join(', ')})`;
    if (f.on_delete !== 'NO_ACTION') s += ` ON DELETE ${f.on_delete.replace(/_/g, ' ')}`;
    if (f.on_update !== 'NO_ACTION') s += ` ON UPDATE ${f.on_update.replace(/_/g, ' ')}`;
    out.push(`${s};`);
  }
  go();
  pushModules(modules.filter(isTrigger));
  for (const p of policies) {
    const preds = predicates
      .filter((x) => x.psch === p.sch && x.policy === p.name)
      .map(
        (x) =>
          `  ADD ${x.ptype} PREDICATE ${unwrap(x.def)} ON ${full(x.tsch, x.ttbl)}${x.op ? ` ${x.op.replace(/_/g, ' ')}` : ''}`,
      );
    out.push(
      `-- Row-Level Security: ${preds.length} predicates`,
      `CREATE SECURITY POLICY ${full(p.sch, p.name)}`,
      preds.join(',\n'),
    );
    out.push(
      `  WITH (STATE = ${p.is_enabled ? 'ON' : 'OFF'}, SCHEMABINDING = ${p.is_schema_bound ? 'ON' : 'OFF'});`,
    );
    go();
  }
  if (migrations.length) {
    out.push('-- Applied migrations');
    out.push('INSERT INTO [dbo].[SequelizeMeta] ([name]) VALUES');
    out.push(migrations.map((m) => `  (N'${m.replace(/'/g, "''")}')`).join(',\n') + ';');
    go();
  }
  fs.mkdirSync(path.join(root, 'db', 'backup'), { recursive: true });
  fs.writeFileSync(path.join(root, 'db', 'backup', 'schema.sql'), out.join('\n'));

  // ── db/schema.dbml ───────────────────────────────────────────────────────────────────
  const d = [];
  const dq = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  d.push(
    '// GENERATED by scripts/db/export-schema.js (npm run db:export). Do not edit by hand.',
    `// Migrations applied: ${migrations.length} (last: ${migrations.at(-1) || 'none'}). Explained in db/README.md.`,
    '',
    `Project cinema_booking_platform {`,
    `  database_type: 'SQL Server'`,
    `  Note: 'Multi-tenant cinema booking platform. Tables marked [RLS] are filtered and blocked by SQL Server Row-Level Security on SESSION_CONTEXT(TenantId).'`,
    '}',
    '',
  );
  for (const t of appTables) {
    const cols = columns.get(t.id) || [];
    const pkCols = new Set(
      ((indexesByTable.get(t.id) || []).find((x) => x.pk)?.keys || []).map((k) => k.col),
    );
    const singlePk = pkCols.size === 1;
    d.push(`Table ${t.sch}.${t.tbl} {`);
    for (const c of cols) {
      const s = [];
      if (singlePk && pkCols.has(c.name)) s.push('pk');
      if (c.is_identity) s.push('increment');
      s.push(c.is_nullable ? 'null' : 'not null');
      if (c.default_def) s.push(`default: \`${unwrap(c.default_def).replace(/`/g, "'")}\``);
      if (c.computed) s.push(`note: 'computed: ${dq(c.computed)}'`);
      const type = sqlType(c).toLowerCase().replace(/\s/g, '');
      d.push(`  ${c.name} "${type}" [${s.join(', ')}]`);
    }
    const idx = (indexesByTable.get(t.id) || []).filter((x) => !(x.pk && singlePk));
    if (idx.length) {
      d.push('', '  indexes {');
      for (const x of idx) {
        const cols2 = x.keys.map((k) => k.col);
        const settings = [`name: '${dq(x.name)}'`];
        if (x.pk) settings.unshift('pk');
        else if (x.is_unique) settings.unshift('unique');
        const notes = [];
        if (x.filter) notes.push(`where ${x.filter}`);
        if (x.includes.length) notes.push(`include ${x.includes.join(', ')}`);
        if (notes.length) settings.push(`note: '${dq(notes.join('; '))}'`);
        d.push(`    (${cols2.join(', ')}) [${settings.join(', ')}]`);
      }
      d.push('  }');
    }
    const notes = [];
    if (rlsTables.has(`${t.sch}.${t.tbl}`)) notes.push('[RLS] tenant-isolated by sec.TenantPolicy');
    for (const c of checks.get(t.id) || []) notes.push(`CHECK ${c.name}: ${c.definition}`);
    if (notes.length) d.push('', `  Note: '''`, ...notes.map((n) => `  ${n.replace(/'''/g, "'")}`), `  '''`);
    d.push('}', '');
  }
  for (const f of fks.values()) {
    const l = f.pcols.length > 1 ? `(${f.pcols.join(', ')})` : f.pcols[0];
    const r = f.rcols.length > 1 ? `(${f.rcols.join(', ')})` : f.rcols[0];
    const settings = [];
    if (f.on_delete !== 'NO_ACTION') settings.push(`delete: ${f.on_delete.replace(/_/g, ' ').toLowerCase()}`);
    if (f.on_update !== 'NO_ACTION') settings.push(`update: ${f.on_update.replace(/_/g, ' ').toLowerCase()}`);
    d.push(
      `Ref ${f.name}: ${f.psch}.${f.ptbl}.${l} > ${f.rsch}.${f.rtbl}.${r}${settings.length ? ` [${settings.join(', ')}]` : ''}`,
    );
  }
  fs.writeFileSync(path.join(root, 'db', 'schema.dbml'), `${d.join('\n')}\n`);

  console.log(
    `Exported ${appTables.length} tables, ${indexes.size} indexes, ${fks.size} foreign keys, ` +
      `${[...checks.values()].flat().length} checks, ${predicates.length} RLS predicates, ${migrations.length} migrations ` +
      '→ db/schema.dbml, db/backup/schema.sql',
  );
}

main().catch(async (e) => {
  console.error(e.message);
  await sequelize.close().catch(() => {});
  process.exit(1);
});
