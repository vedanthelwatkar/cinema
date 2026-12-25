/*
  Creates the four SQL Server logins/users for the platform. Run as a sysadmin, in SSMS (Query ->
  SQLCMD Mode) or sqlcmd, after replacing every <...> placeholder: the script stops before it changes
  anything if a login it must create still has the sample password. Never commit real passwords.
  Safe to run again; run it after restoring a backup from another server too, because that leaves the
  database users without their logins.

    cbp_app        services (booking, backoffice, inventory, partner): read/write, EXECUTE on
                   dbo only. NOT db_owner. Subject to Row-Level Security; setting the Bypass key
                   does nothing for it (D51).
    cbp_system     the services' system pool (DB_SYSTEM_USER): pre-tenant lookups, platform routes
                   and jobs. Same rights as cbp_app; the RLS predicate honours Bypass only for
                   this user, cbp_migrator and db_owner. The user names are fixed: the
                   predicate checks them.
    cbp_migrator   migrations/seeders only (DB_MIGRATION_USER): DDL rights, including the
                   security policy and database options the migrations change.
    cbp_reporting  reporting service: placeholder for now; SELECT on the rpt schema views is
                   granted by the Week 7 reporting migration.

  The target database (DbName) must already exist: this script does NOT create it
  (CREATE DATABASE first, e.g. sqlcmd -Q "CREATE DATABASE [cbp]").
  Afterwards, and after every db:migrate, run limit-logins.sql: it takes away the rights on single tables, which
  this script can't do before they exist.
  Then run the first db:migrate with no other connections to the database (see
  docs/database.md, Database-level settings).

  Set the database name in the :setvar line below: it wins over sqlcmd -v DbName=...
  sqlcmd example:  sqlcmd -S <server> -E -i create-logins.sql
*/
:setvar DbName "cbp"

:on error exit

USE master;
GO
-- The sample passwords are public: never create a login with one.
DECLARE @unfilled NVARCHAR(400) = N'';
SELECT @unfilled += N' ' + p.name
  FROM (VALUES (N'cbp_app', N'<strong-password-app>'), (N'cbp_migrator', N'<strong-password-migrator>'),
               (N'cbp_reporting', N'<strong-password-reporting>'), (N'cbp_system', N'<strong-password-system>')) p(name, pw)
 WHERE p.pw LIKE N'<strong-password-%' AND NOT EXISTS (SELECT 1 FROM sys.sql_logins l WHERE l.name = p.name);
IF @unfilled <> N''
BEGIN
  SET @unfilled = N'Fill in the password placeholders first. Nothing was changed. Missing for:' + @unfilled;
  THROW 50000, @unfilled, 1;
END
GO
IF NOT EXISTS (SELECT 1 FROM sys.sql_logins WHERE name = N'cbp_app')
  CREATE LOGIN cbp_app WITH PASSWORD = N'<strong-password-app>', CHECK_POLICY = ON, DEFAULT_DATABASE = [$(DbName)];
IF NOT EXISTS (SELECT 1 FROM sys.sql_logins WHERE name = N'cbp_migrator')
  CREATE LOGIN cbp_migrator WITH PASSWORD = N'<strong-password-migrator>', CHECK_POLICY = ON, DEFAULT_DATABASE = [$(DbName)];
IF NOT EXISTS (SELECT 1 FROM sys.sql_logins WHERE name = N'cbp_reporting')
  CREATE LOGIN cbp_reporting WITH PASSWORD = N'<strong-password-reporting>', CHECK_POLICY = ON, DEFAULT_DATABASE = [$(DbName)];
IF NOT EXISTS (SELECT 1 FROM sys.sql_logins WHERE name = N'cbp_system')
  CREATE LOGIN cbp_system WITH PASSWORD = N'<strong-password-system>', CHECK_POLICY = ON, DEFAULT_DATABASE = [$(DbName)];
GO

USE [$(DbName)];
GO
-- Application login: data only, no DDL, not db_owner.
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'cbp_app')
  CREATE USER cbp_app FOR LOGIN cbp_app WITH DEFAULT_SCHEMA = dbo;
-- Links the user to this server's login again (a restored database keeps the old server's link).
ALTER USER cbp_app WITH LOGIN = cbp_app;
ALTER ROLE db_datareader ADD MEMBER cbp_app;
ALTER ROLE db_datawriter ADD MEMBER cbp_app;
-- EXECUTE on dbo only (R12): never on sec, never database-wide. Re-running narrows older grants.
REVOKE EXECUTE TO cbp_app;
GRANT EXECUTE ON SCHEMA::dbo TO cbp_app;
GO

-- System login (D51): same data rights as the app; RLS Bypass counts only for it.
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'cbp_system')
  CREATE USER cbp_system FOR LOGIN cbp_system WITH DEFAULT_SCHEMA = dbo;
ALTER USER cbp_system WITH LOGIN = cbp_system;
ALTER ROLE db_datareader ADD MEMBER cbp_system;
ALTER ROLE db_datawriter ADD MEMBER cbp_system;
-- Same EXECUTE scope as cbp_app; re-running narrows older, wider grants.
REVOKE EXECUTE TO cbp_system;
GRANT EXECUTE ON SCHEMA::dbo TO cbp_system;
GO

-- RLS schema owned by dbo (created here so cbp_migrator needs no IMPERSONATE on dbo).
IF SCHEMA_ID(N'sec') IS NULL EXEC(N'CREATE SCHEMA sec AUTHORIZATION dbo');
-- The client's table groups (D100, D102), owned by dbo for the same reason.
IF SCHEMA_ID(N'Master') IS NULL EXEC(N'CREATE SCHEMA Master AUTHORIZATION dbo');
IF SCHEMA_ID(N'System') IS NULL EXEC(N'CREATE SCHEMA System AUTHORIZATION dbo');
GO

-- Migration login: DDL (tables, indexes, schemas, functions), the RLS security policy and the
-- database options set by 202612040900-db-settings. Reads/writes for seeders.
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'cbp_migrator')
  CREATE USER cbp_migrator FOR LOGIN cbp_migrator WITH DEFAULT_SCHEMA = dbo;
ALTER USER cbp_migrator WITH LOGIN = cbp_migrator;
ALTER ROLE db_ddladmin ADD MEMBER cbp_migrator;
ALTER ROLE db_datareader ADD MEMBER cbp_migrator;
ALTER ROLE db_datawriter ADD MEMBER cbp_migrator;
GRANT ALTER ANY SECURITY POLICY TO cbp_migrator;
GRANT ALTER ANY SCHEMA TO cbp_migrator;
GRANT ALTER ON DATABASE::[$(DbName)] TO cbp_migrator;
GRANT REFERENCES TO cbp_migrator;
GO

-- Reporting login: placeholder. Week 7 grants SELECT on SCHEMA::rpt only.
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'cbp_reporting')
  CREATE USER cbp_reporting FOR LOGIN cbp_reporting WITH DEFAULT_SCHEMA = dbo;
ALTER USER cbp_reporting WITH LOGIN = cbp_reporting;
GO
