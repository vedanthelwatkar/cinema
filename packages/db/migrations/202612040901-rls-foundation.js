'use strict';
// Schema `sec` and the tenant predicate (docs/tenancy-and-security.md → Layer 2).
// Fails closed: with no SESSION_CONTEXT TenantId (and no Bypass) the predicate matches nothing.
// The security policy sec.TenantPolicy is created by addTenantRls() with the first tenant table.
const { run, schemaExists, objectExists, policyExists } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    // Normally created by scripts/create-logins.sql (as sysadmin, owned by dbo) so the migration
    // login needs no IMPERSONATE on dbo. Fallback for a DDL login that may create it itself.
    if (!(await schemaExists(queryInterface, 'sec'))) {
      await run(queryInterface, "EXEC(N'CREATE SCHEMA sec');");
    }
    if (!(await objectExists(queryInterface, 'sec.fn_tenant_predicate'))) {
      await run(
        queryInterface,
        `EXEC(N'CREATE FUNCTION sec.fn_tenant_predicate(@TenantId INT)
RETURNS TABLE WITH SCHEMABINDING AS
RETURN SELECT 1 AS ok
WHERE @TenantId = CAST(SESSION_CONTEXT(N''TenantId'') AS INT)
   OR CAST(SESSION_CONTEXT(N''Bypass'') AS BIT) = 1;');`,
      );
    }
  },

  async down(queryInterface) {
    if (await policyExists(queryInterface, 'sec.TenantPolicy')) {
      throw new Error(
        'Refusing to drop sec.fn_tenant_predicate: sec.TenantPolicy still exists (roll back tenant tables first)',
      );
    }
    if (await objectExists(queryInterface, 'sec.fn_tenant_predicate')) {
      await run(queryInterface, 'DROP FUNCTION sec.fn_tenant_predicate;');
    }
    if (await schemaExists(queryInterface, 'sec')) await run(queryInterface, 'DROP SCHEMA sec;');
  },
};
