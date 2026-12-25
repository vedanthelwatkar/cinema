/*
  Takes away what the services' logins must never do (D128). Run by a sysadmin or a db_owner after every db:migrate,
  because it can only name tables that exist; safe to run again, and it holds no passwords:

    sqlcmd -S <server> -E -C -b -d <database> -i limit-logins.sql

  - The schemas sec, Master and System belong to dbo. When a migration had to create one itself, it belongs to
    cbp_migrator, and every read of a table with Row-Level Security in it is refused.
  - cbp_app can't write a list that all companies share: every table without a TenantId, the tax rates and
    SequelizeMeta included. Platform admins change those lists as cbp_system.
  - cbp_system can't write what only the DBA or a migration writes: the tax rates, the address lists and SequelizeMeta.
  In production the services don't start until this has run once. They can't see that a later migration added a table,
  so it belongs to every update.
*/
:on error exit
SET NOCOUNT ON;
SET XACT_ABORT ON;

IF USER_ID(N'cbp_app') IS NULL OR USER_ID(N'cbp_system') IS NULL OR OBJECT_ID(N'dbo.State_Tax_Master') IS NULL
  THROW 50001, N'Run create-logins.sql and db:migrate on this database first.', 1;

DECLARE @sql NVARCHAR(MAX) = N'';

SELECT @sql += N'ALTER AUTHORIZATION ON SCHEMA::' + QUOTENAME(s.name) + N' TO dbo;'
  FROM sys.schemas s
 WHERE s.name IN (N'sec', N'Master', N'System') AND s.principal_id <> USER_ID(N'dbo');

-- dbo.Tenant is the company's own row, protected by Row-Level Security on its Id.
SELECT @sql += N'DENY INSERT, UPDATE, DELETE ON ' + QUOTENAME(SCHEMA_NAME(t.schema_id)) + N'.' + QUOTENAME(t.name) + N' TO cbp_app;'
  FROM sys.tables t
 WHERE t.is_ms_shipped = 0 AND t.object_id <> OBJECT_ID(N'dbo.Tenant')
   AND NOT EXISTS (SELECT 1 FROM sys.columns c WHERE c.object_id = t.object_id AND c.name = N'TenantId');

SELECT @sql += N'DENY INSERT, UPDATE, DELETE ON ' + x.name + N' TO cbp_system;'
  FROM (VALUES (N'dbo.State_Tax_Master'), (N'dbo.SequelizeMeta'), (N'Master.District'), (N'Master.CityDistrictMapping'),
               (N'Master.PostalCode'), (N'Master.PostalArea'), (N'Master.PostalAreaMapping'), (N'Master.Village'),
               (N'Master.VillagePostalCodeMapping')) x (name)
 WHERE OBJECT_ID(x.name) IS NOT NULL;

EXEC sys.sp_executesql @sql;
PRINT N'The logins cbp_app and cbp_system are limited.';
GO
