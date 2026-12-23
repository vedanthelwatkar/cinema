'use strict';
// D99: a separate "create" permission beside read, edit and delete. Until now a role that could
// edit could also create, so existing roles keep that right: CanCreate starts as CanEdit.
//
// One transaction: the column, the backfill and the check arrive together or not at all, so
// "the column exists" always means "the backfill ran" and a re-run never grants anything again.
// Touching the role gives it a new RowVersion: a role form opened before the upgrade is refused as
// stale instead of saving the old grid and dropping create.
// Each step is its own EXEC because SQL Server compiles a batch before the new column exists.
const { columnExists, runBypassed } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    if (await columnExists(queryInterface, 'dbo.RolePermission', 'CanCreate')) return;
    await runBypassed(
      queryInterface,
      `EXEC(N'ALTER TABLE dbo.RolePermission ADD CanCreate BIT NOT NULL CONSTRAINT DF_RolePermission_CanCreate DEFAULT 0;');
  EXEC(N'UPDATE dbo.RolePermission SET CanCreate = 1 WHERE CanEdit = 1 AND CanRead = 1;');
  EXEC(N'UPDATE r SET UpdatedAtUtc = SYSUTCDATETIME() FROM dbo.Role r WHERE EXISTS (SELECT 1 FROM dbo.RolePermission p WHERE p.TenantId = r.TenantId AND p.RoleId = r.Id AND p.CanCreate = 1);');
  EXEC(N'ALTER TABLE dbo.RolePermission ADD CONSTRAINT CK_RolePermission_CanCreate CHECK (CanCreate = 0 OR CanRead = 1);');`,
    );
  },

  // Refuses once a row differs from what the backfill would give it: dropping the column would lose that.
  async down(queryInterface) {
    if (!(await columnExists(queryInterface, 'dbo.RolePermission', 'CanCreate'))) return;
    await runBypassed(
      queryInterface,
      `DECLARE @n INT = (SELECT COUNT(*) FROM dbo.RolePermission WITH (UPDLOCK, HOLDLOCK) WHERE CanCreate <> CASE WHEN CanEdit = 1 AND CanRead = 1 THEN 1 ELSE 0 END);
  IF @n > 0
  BEGIN
    DECLARE @msg NVARCHAR(400) = CONCAT(N'Refusing to drop dbo.RolePermission.CanCreate: ', @n, N' row(s) differ from what CanEdit gives. down() never drops data.');
    THROW 50001, @msg, 1;
  END;
  ALTER TABLE dbo.RolePermission DROP CONSTRAINT CK_RolePermission_CanCreate, DF_RolePermission_CanCreate;
  ALTER TABLE dbo.RolePermission DROP COLUMN CanCreate;`,
    );
  },
};
