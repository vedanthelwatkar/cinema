'use strict';
// Guarded-DDL helpers for packages/db/migrations (docs/database.md → Migrations).
// Existence checks take names as replacements. DDL itself is written as static SQL in each
// migration; the only identifiers spliced into SQL here come from migration code and must
// pass IDENT (never from requests).
const { QueryTypes } = require('sequelize');

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function ident(name) {
  if (!IDENT.test(name)) throw new Error(`Unsafe identifier: ${name}`);
  return `[${name}]`;
}

/** 'dbo.Tenant' → { schema: 'dbo', table: 'Tenant', quoted: '[dbo].[Tenant]' } */
function qualified(name) {
  const [schema, table, extra] = name.split('.');
  if (!table || extra) throw new Error(`Use schema-qualified names like dbo.Tenant, got ${name}`);
  return { schema, table, quoted: `${ident(schema)}.${ident(table)}` };
}

async function run(qi, sql) {
  await qi.sequelize.query(sql, { type: QueryTypes.RAW });
}

async function scalar(qi, sql, replacements) {
  const rows = await qi.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
  return rows.length ? Object.values(rows[0])[0] : null;
}

const exists = (qi, sql, replacements) => scalar(qi, sql, replacements).then((v) => Boolean(v));

/** Bracketed name for OBJECT_ID(): 'dbo.User' → '[dbo].[User]' (User is a reserved word). */
const oid = (name) => qualified(name).quoted;

const tableExists = (qi, name) =>
  exists(qi, "SELECT CASE WHEN OBJECT_ID(:name, N'U') IS NULL THEN 0 ELSE 1 END AS e", { name: oid(name) });
/** A bare name (no schema) means dbo, whatever the login's default schema is (A41). */
const objectExists = (qi, name) =>
  exists(qi, 'SELECT CASE WHEN OBJECT_ID(:name) IS NULL THEN 0 ELSE 1 END AS e', {
    name: name.includes('.') ? name : `dbo.${name}`,
  });
const schemaExists = (qi, name) =>
  exists(qi, 'SELECT COUNT(*) AS e FROM sys.schemas WHERE name = :name', { name });
const indexExists = (qi, table, index) =>
  exists(qi, 'SELECT COUNT(*) AS e FROM sys.indexes WHERE object_id = OBJECT_ID(:table) AND name = :index', {
    table: oid(table),
    index,
  });
const columnExists = (qi, table, column) =>
  exists(qi, 'SELECT COUNT(*) AS e FROM sys.columns WHERE object_id = OBJECT_ID(:table) AND name = :column', {
    table: oid(table),
    column,
  });
const policyExists = (qi, name) =>
  exists(
    qi,
    "SELECT COUNT(*) AS e FROM sys.security_policies p JOIN sys.schemas s ON s.schema_id = p.schema_id WHERE s.name + N'.' + p.name = :name",
    { name },
  );

/** Create the table if missing. `ddl` is a static CREATE TABLE statement. */
async function createTable(qi, name, ddl) {
  if (!(await tableExists(qi, name))) await run(qi, ddl);
}

/** Create the index if missing. `ddl` is a static CREATE [UNIQUE] INDEX statement. */
async function createIndex(qi, table, index, ddl) {
  if (!(await indexExists(qi, table, index))) await run(qi, ddl);
}

/** Add a named constraint (FK/CK/UQ/DF) if no object with that name exists. */
async function addConstraint(qi, name, ddl) {
  if (!(await objectExists(qi, name))) await run(qi, ddl);
}

/**
 * Run static T-SQL `body` in one XACT_ABORT transaction with the RLS Bypass key set, so a
 * COUNT(*) sees every tenant's rows (without it RLS hides them all and a data pre-check passes
 * on anything). Any error rolls everything back. Migrations only: the migration login is one of
 * the users the predicate lets bypass (D51); it refuses to run for anyone else, since the checks
 * would then count nothing.
 *
 * The key is cleared in CATCH (the body runs one scope down, via EXEC, so compile errors such as
 * a missing table are caught too). A batch cancelled from the client (timeout) never reaches
 * CATCH, so on any error every pooled connection is discarded as well: none can keep Bypass.
 */
async function runBypassed(qi, body) {
  const escaped = body.replace(/'/g, "''");
  try {
    await run(
      qi,
      // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static migration DDL; body is migration code, never request input
      `SET XACT_ABORT ON;
BEGIN TRY
  BEGIN TRANSACTION;
  EXEC sp_set_session_context @key = N'Bypass', @value = 1;
  IF NOT EXISTS (SELECT 1 FROM sec.fn_tenant_predicate(-1))
    THROW 50003, N'RLS Bypass is not honoured for this database user; run migrations as cbp_migrator (D51).', 1;
  EXEC(N'${escaped}');
  EXEC sp_set_session_context @key = N'Bypass', @value = NULL;
  COMMIT TRANSACTION;
END TRY
BEGIN CATCH
  IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
  EXEC sp_set_session_context @key = N'Bypass', @value = NULL;
  THROW;
END CATCH;`,
    );
  } catch (err) {
    const pool = qi.sequelize.connectionManager && qi.sequelize.connectionManager.pool;
    if (pool && pool.destroyAllNow) await pool.destroyAllNow().catch(() => {});
    throw err;
  }
}

/**
 * Replace CHECK `name` on `table` (or add it if missing) atomically: under Bypass, refuse with a
 * clear message if any row breaks the new rule (`badWhere`, a static predicate), then DROP and ADD
 * in the same transaction. A failure leaves the old rule exactly as it was.
 * @param {{ table: string, name: string, check: string, badWhere: string }} spec
 *   check = the CHECK body, e.g. "(Col IS NULL OR Col LIKE '...')"
 */
async function replaceCheck(qi, { table, name, check, badWhere }) {
  const q = qualified(table);
  const t = q.quoted;
  const n = ident(name);
  await runBypassed(
    qi,
    // tenancy-check: allow static migration DDL; names pass ident(), badWhere/check are migration code
    `DECLARE @bad INT = (SELECT COUNT(*) FROM ${t} WITH (UPDLOCK, HOLDLOCK) WHERE ${badWhere});
  IF @bad > 0
  BEGIN
    DECLARE @msg NVARCHAR(400) = CONCAT(@bad, N' row(s) in ${table} break the new rule ${name}; fix them, then re-run.');
    THROW 50001, @msg, 1;
  END;
  IF OBJECT_ID(N'${ident(q.schema)}.${n}') IS NOT NULL ALTER TABLE ${t} DROP CONSTRAINT ${n};
  ALTER TABLE ${t} ADD CONSTRAINT ${n} CHECK ${check};`,
  );
}

/**
 * Row count from metadata (sys.partitions). Deliberately NOT `COUNT(*)`: RLS would make a
 * migrator session without tenant context see zero rows and drop real data.
 */
async function rowCount(qi, name) {
  if (!(await tableExists(qi, name))) return 0;
  const n = await scalar(
    qi,
    'SELECT COALESCE(SUM(p.rows), 0) AS n FROM sys.partitions p WHERE p.object_id = OBJECT_ID(:name) AND p.index_id IN (0, 1)',
    { name: oid(name) },
  );
  return Number(n);
}

/**
 * down(): drop tables in order, but throw (naming table + rows) if any holds data, or if a table
 * outside `names` still references one of them (its DROP would fail half-way). Each table's RLS
 * predicates are removed in the same transaction as its DROP, so a failed DROP never leaves a
 * table without RLS.
 */
async function dropTablesIfEmpty(qi, names) {
  for (const name of names) {
    const n = await rowCount(qi, name);
    if (n > 0) throw new Error(`Refusing to drop ${name}: it holds ${n} row(s). down() never drops data.`);
  }
  const list = names.map(oid).join(',');
  const blockers = await qi.sequelize.query(
    `SELECT fk.name AS fk, OBJECT_SCHEMA_NAME(fk.parent_object_id) + N'.' + OBJECT_NAME(fk.parent_object_id) AS child
       FROM sys.foreign_keys fk
      WHERE fk.referenced_object_id IN (SELECT OBJECT_ID(value) FROM STRING_SPLIT(:list, N','))
        AND fk.parent_object_id NOT IN (SELECT OBJECT_ID(value) FROM STRING_SPLIT(:list, N','))`,
    { replacements: { list }, type: QueryTypes.SELECT },
  );
  if (blockers.length)
    throw new Error(
      `Refusing to drop ${names.join(', ')}: still referenced by ${blockers.map((b) => `${b.child} (${b.fk})`).join(', ')}. Undo the later migration first.`,
    );
  for (const name of names) {
    if (!(await tableExists(qi, name))) continue;
    const rls = await rlsDropSql(qi, name);
    const q = qualified(name).quoted;
    // A4.17: the row check is repeated inside the DROP's transaction under an exclusive table
    // lock, so a row inserted after the check above still stops the drop.
    await run(
      qi,
      // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static DDL; the table name passes ident() via qualified()
      `SET XACT_ABORT ON; BEGIN TRANSACTION;
DECLARE @locked BIGINT; SELECT @locked = COUNT_BIG(*) FROM ${q} WITH (TABLOCKX, HOLDLOCK);
IF EXISTS (SELECT 1 FROM sys.partitions WHERE object_id = OBJECT_ID(N'${q}') AND index_id IN (0, 1) AND rows > 0)
  THROW 50002, N'Refusing to drop ${name}: it holds rows. down() never drops data.', 1;
${rls || ''} DROP TABLE ${q}; COMMIT TRANSACTION;`,
    );
  }
}

const PREDICATE_EXISTS_SQL = `
SELECT COUNT(*) AS e
FROM sys.security_predicates sp
JOIN sys.security_policies p ON p.object_id = sp.object_id
JOIN sys.schemas ps ON ps.schema_id = p.schema_id
WHERE ps.name = N'sec' AND p.name = N'TenantPolicy'
  AND sp.target_object_id = OBJECT_ID(:table)
  AND sp.predicate_type_desc = :type
  AND (:op IS NULL OR sp.operation_desc = :op)`;

/**
 * Add filter + block (AFTER INSERT, AFTER UPDATE) predicates for `table` to sec.TenantPolicy,
 * creating the policy on first use. Guarded per predicate via sys.security_predicates.
 * @param {object} qi queryInterface
 * @param {string} table schema-qualified, e.g. 'dbo.Cinema'
 * @param {string} [column] tenant column; 'Id' for dbo.Tenant
 */
async function addTenantRls(qi, table, column = 'TenantId') {
  const sql = await tenantRlsSql(qi, table, column);
  if (sql) await run(qi, sql);
}

/** The statement adding `table`'s missing RLS predicates, or null when it has them all. */
async function tenantRlsSql(qi, table, column = 'TenantId') {
  const t = qualified(table).quoted;
  const fn = `sec.fn_tenant_predicate(${ident(column)})`;
  const wanted = [
    { type: 'FILTER', op: null, clause: `ADD FILTER PREDICATE ${fn} ON ${t}` },
    { type: 'BLOCK', op: 'AFTER INSERT', clause: `ADD BLOCK PREDICATE ${fn} ON ${t} AFTER INSERT` },
    { type: 'BLOCK', op: 'AFTER UPDATE', clause: `ADD BLOCK PREDICATE ${fn} ON ${t} AFTER UPDATE` },
  ];
  const policy = await policyExists(qi, 'sec.TenantPolicy');
  const missing = [];
  for (const w of wanted) {
    if (!policy || !(await exists(qi, PREDICATE_EXISTS_SQL, { table: oid(table), type: w.type, op: w.op })))
      missing.push(w.clause);
  }
  if (!missing.length) return null;
  return policy
    ? 'ALTER SECURITY POLICY sec.TenantPolicy ' + missing.join(', ') + ';'
    : 'CREATE SECURITY POLICY sec.TenantPolicy ' + missing.join(', ') + ' WITH (STATE = ON);';
}

/**
 * A4.5: create a tenant table and add its RLS predicates in ONE transaction, so no moment exists
 * where the table is there without RLS. `ddl` is the static CREATE TABLE statement. If the table
 * already exists (a re-run), only missing predicates are added. Use this for every new tenant
 * table; indexes can follow with createIndex.
 */
async function createTenantTable(qi, name, ddl, column = 'TenantId') {
  if (await tableExists(qi, name)) return addTenantRls(qi, name, column);
  const rls = await tenantRlsSql(qi, name, column);
  // The policy statement is compiled after the CREATE has run (EXEC), so it can name the table.
  await run(
    qi,
    // eslint-disable-next-line no-restricted-syntax -- tenancy-check: allow static DDL from the migration; the policy SQL comes from tenantRlsSql (catalog names)
    `SET XACT_ABORT ON; BEGIN TRANSACTION; ${ddl} EXEC(N'${rls.replace(/'/g, "''")}'); COMMIT TRANSACTION;`,
  );
}

/**
 * A4.16: rename an index, re-runnably. An earlier migration re-run after this one recreates the old
 * name, so when both exist the old copy is dropped instead of keeping a duplicate. Names pass ident().
 */
async function renameIndex(qi, table, from, to) {
  const q = qualified(table);
  if (!(await indexExists(qi, table, from))) return;
  // tenancy-check: allow static DDL; names pass ident()
  if (await indexExists(qi, table, to)) await run(qi, `DROP INDEX ${ident(from)} ON ${q.quoted};`);
  else {
    ident(from);
    ident(to);
    await qi.sequelize.query("EXEC sp_rename @objname = :obj, @newname = :to, @objtype = N'INDEX';", {
      replacements: { obj: `${q.schema}.${q.table}.${from}`, to },
      type: QueryTypes.RAW,
    });
  }
}

/**
 * The statement that removes every predicate for `table` from sec.TenantPolicy, or null if it
 * has none. The last table's removal drops the policy itself (a policy can't be empty).
 */
async function rlsDropSql(qi, table) {
  if (!(await policyExists(qi, 'sec.TenantPolicy'))) return null;
  const t = qualified(table).quoted;
  const drops = [];
  if (await exists(qi, PREDICATE_EXISTS_SQL, { table: oid(table), type: 'FILTER', op: null }))
    drops.push(`DROP FILTER PREDICATE ON ${t}`);
  for (const op of ['AFTER INSERT', 'AFTER UPDATE']) {
    if (await exists(qi, PREDICATE_EXISTS_SQL, { table: oid(table), type: 'BLOCK', op }))
      drops.push(`DROP BLOCK PREDICATE ON ${t} ${op}`);
  }
  if (!drops.length) return null;
  const others = await scalar(
    qi,
    `SELECT COUNT(*) AS n FROM sys.security_predicates sp
       JOIN sys.security_policies p ON p.object_id = sp.object_id
      WHERE p.name = N'TenantPolicy' AND SCHEMA_NAME(p.schema_id) = N'sec'
        AND sp.target_object_id <> OBJECT_ID(:table)`,
    { table: oid(table) },
  );
  if (Number(others) === 0) return 'DROP SECURITY POLICY sec.TenantPolicy;';
  return 'ALTER SECURITY POLICY sec.TenantPolicy ' + drops.join(', ') + ';';
}

/** Remove every predicate for `table` from sec.TenantPolicy (used by down()). */
async function removeTenantRls(qi, table) {
  const sql = await rlsDropSql(qi, table);
  if (sql) await run(qi, sql);
}

/**
 * Add constraint `name` on `table` with static DDL `sql` if it is missing, first refusing with
 * a clear message (counted under Bypass) when rows break it (`badWhere`, a static predicate).
 */
async function addCheckedConstraint(qi, { table, name, badWhere, sql }) {
  const q = qualified(table);
  const n = ident(name);
  if (await objectExists(qi, `${q.schema}.${name}`)) return;
  await runBypassed(
    qi,
    // tenancy-check: allow static migration DDL; names pass ident(), badWhere/sql are migration code
    `DECLARE @bad INT = (SELECT COUNT(*) FROM ${q.quoted} WITH (UPDLOCK, HOLDLOCK) WHERE ${badWhere});
  IF @bad > 0
  BEGIN
    DECLARE @msg NVARCHAR(400) = CONCAT(@bad, N' row(s) in ${table} break the new rule ${name}; fix them, then re-run.');
    THROW 50001, @msg, 1;
  END;
  IF OBJECT_ID(N'${ident(q.schema)}.${n}') IS NULL ${sql}`,
  );
}

/**
 * Create a (filtered) unique index if missing, first refusing with a clear message (counted under
 * Bypass) when existing rows would break it. `duplicates` is a static query returning the number
 * of offending groups, e.g. SELECT COUNT(*) FROM (SELECT 1 AS x FROM t WHERE … GROUP BY … HAVING
 * COUNT(*) > 1) d. Without it, a duplicate stops the migration with a bare "duplicate key" error.
 */
async function createIndexChecked(qi, { table, name, duplicates, sql }) {
  if (await indexExists(qi, table, name)) return;
  await runBypassed(
    qi,
    // tenancy-check: allow static migration DDL; duplicates/sql are migration code
    `DECLARE @bad INT = (${duplicates});
  IF @bad > 0
  BEGIN
    DECLARE @msg NVARCHAR(400) = CONCAT(@bad, N' group(s) in ${table} break the new unique index ${ident(name)}; fix them, then re-run.');
    THROW 50001, @msg, 1;
  END;
  ${sql}`,
  );
}

module.exports = {
  ident,
  oid,
  qualified,
  run,
  scalar,
  tableExists,
  objectExists,
  schemaExists,
  indexExists,
  columnExists,
  policyExists,
  createTable,
  createIndex,
  addConstraint,
  runBypassed,
  replaceCheck,
  addCheckedConstraint,
  createIndexChecked,
  rowCount,
  dropTablesIfEmpty,
  addTenantRls,
  createTenantTable,
  renameIndex,
  removeTenantRls,
};
