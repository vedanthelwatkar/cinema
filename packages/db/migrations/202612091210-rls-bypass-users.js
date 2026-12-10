'use strict';
// A4.1 / R12 (D51): the RLS Bypass key used to be trusted from any session. One stacked SQL
// injection through the app login (setting the Bypass key, then reading) would have
// exposed every tenant's rows. From here on Bypass counts only for these database users:
//   cbp_system    the services' system pool (withSystemContext: pre-tenant lookups, platform, jobs)
//   cbp_migrator  migrations (data pre-checks under Bypass, migrationHelpers.runBypassed)
//   db_owner      members (sa/dbo in a dev container): they can switch the policy off anyway.
// The app login cbp_app can still set the key, but the predicate ignores it.
//
// A function bound to a security policy can't be altered, so the policy is dropped, the function
// altered and the policy re-created with exactly the predicates it had (read from the catalog),
// all in one XACT_ABORT transaction: no moment without RLS, and any error rolls back to the old
// policy. Re-runnable: skipped once the function names cbp_system.
//
// Deploy note: dropping and re-creating the policy takes a schema lock on every tenant table.
// Run it in a maintenance window with the services stopped; it gives up after 30 s of waiting
// for locks (error 1222) and changes nothing, so it can simply be re-run.
const { run, scalar } = require('../src/migrationHelpers');

const definition = (qi) => scalar(qi, "SELECT OBJECT_DEFINITION(OBJECT_ID(N'sec.fn_tenant_predicate')) AS d");

const SWAP_SQL = `SET XACT_ABORT ON;
SET LOCK_TIMEOUT 30000;
BEGIN TRY
  BEGIN TRANSACTION;
  DECLARE @before INT = (
    SELECT COUNT(*) FROM sys.security_predicates sp
      JOIN sys.security_policies p ON p.object_id = sp.object_id
     WHERE p.name = N'TenantPolicy' AND SCHEMA_NAME(p.schema_id) = N'sec');
  DECLARE @create NVARCHAR(MAX) = (
    SELECT N'CREATE SECURITY POLICY sec.TenantPolicy ' +
           STRING_AGG(CAST(
             CASE WHEN sp.predicate_type_desc = N'FILTER' THEN N'ADD FILTER PREDICATE ' ELSE N'ADD BLOCK PREDICATE ' END +
             N'sec.fn_tenant_predicate(' + QUOTENAME(c.name) + N') ON ' +
             QUOTENAME(OBJECT_SCHEMA_NAME(sp.target_object_id)) + N'.' + QUOTENAME(OBJECT_NAME(sp.target_object_id)) +
             CASE WHEN sp.predicate_type_desc = N'BLOCK' THEN N' ' + sp.operation_desc COLLATE DATABASE_DEFAULT ELSE N'' END
           AS NVARCHAR(MAX)), N', ') +
           N' WITH (STATE = ON);'
      FROM sys.security_predicates sp
      JOIN sys.security_policies p ON p.object_id = sp.object_id
      CROSS APPLY (
        SELECT CASE WHEN sp.predicate_definition LIKE N'%(\\[Id\\])%' ESCAPE N'\\' THEN N'Id' ELSE N'TenantId' END AS name
      ) c
     WHERE p.name = N'TenantPolicy' AND SCHEMA_NAME(p.schema_id) = N'sec'
  );
  IF @create IS NOT NULL DROP SECURITY POLICY sec.TenantPolicy;
  EXEC(N'ALTER FUNCTION sec.fn_tenant_predicate(@TenantId INT)
RETURNS TABLE WITH SCHEMABINDING AS
RETURN SELECT 1 AS ok
WHERE @TenantId = CAST(SESSION_CONTEXT(N''TenantId'') AS INT)
   OR (CAST(SESSION_CONTEXT(N''Bypass'') AS BIT) = 1
       AND (USER_NAME() IN (N''cbp_system'', N''cbp_migrator'') OR IS_MEMBER(N''db_owner'') = 1));');
  IF @create IS NOT NULL EXEC(@create);
  -- The re-created policy must have exactly the predicates it had.
  IF @before <> (
    SELECT COUNT(*) FROM sys.security_predicates sp
      JOIN sys.security_policies p ON p.object_id = sp.object_id
     WHERE p.name = N'TenantPolicy' AND SCHEMA_NAME(p.schema_id) = N'sec' AND p.is_enabled = 1)
    THROW 50004, N'Re-created sec.TenantPolicy does not match the old one; nothing changed.', 1;
  COMMIT TRANSACTION;
END TRY
BEGIN CATCH
  IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
  THROW;
END CATCH;`;

module.exports = {
  async up(queryInterface) {
    const def = await definition(queryInterface);
    if (!def) throw new Error('sec.fn_tenant_predicate is missing: run 202612040901-rls-foundation first');
    if (/cbp_system/.test(def)) return;
    await run(queryInterface, SWAP_SQL);
  },

  async down() {
    // Never widen RLS again: keep the stricter predicate.
  },
};
