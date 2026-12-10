'use strict';
// R12 (D51): append-only tables are append-only for every login, enforced in the database.
//   AuditLog, SeatStatusHistory  no UPDATE, no DELETE.
//   ShowTaxRule                  no DELETE; an UPDATE may only close a version (EffectiveToUtc,
//                                UpdatedBy, UpdatedAtUtc). Its amount, cinema, version number and
//                                start never change once written.
// Triggers rather than DENYs in create-logins.sql: that script runs before the tables exist, and
// a trigger also holds for the system login. Re-runnable: each trigger is created only if missing.
const { run, objectExists } = require('../src/migrationHelpers');

const TRIGGERS = [
  {
    name: 'dbo.TR_AuditLog_AppendOnly',
    sql: `CREATE TRIGGER dbo.TR_AuditLog_AppendOnly ON dbo.AuditLog INSTEAD OF UPDATE, DELETE AS
BEGIN
  SET NOCOUNT ON;
  THROW 50010, N'AuditLog is append-only.', 1;
END;`,
  },
  {
    name: 'dbo.TR_SeatStatusHistory_AppendOnly',
    sql: `CREATE TRIGGER dbo.TR_SeatStatusHistory_AppendOnly ON dbo.SeatStatusHistory INSTEAD OF UPDATE, DELETE AS
BEGIN
  SET NOCOUNT ON;
  THROW 50010, N'SeatStatusHistory is append-only.', 1;
END;`,
  },
  {
    name: 'dbo.TR_ShowTaxRule_NoDelete',
    sql: `CREATE TRIGGER dbo.TR_ShowTaxRule_NoDelete ON dbo.ShowTaxRule INSTEAD OF DELETE AS
BEGIN
  SET NOCOUNT ON;
  THROW 50010, N'ShowTaxRule versions are never deleted.', 1;
END;`,
  },
  {
    name: 'dbo.TR_ShowTaxRule_CloseOnly',
    sql: `CREATE TRIGGER dbo.TR_ShowTaxRule_CloseOnly ON dbo.ShowTaxRule AFTER UPDATE AS
BEGIN
  SET NOCOUNT ON;
  IF UPDATE(TenantId) OR UPDATE(CinemaId) OR UPDATE(Version) OR UPDATE(AmountPaise)
     OR UPDATE(EffectiveFromUtc) OR UPDATE(Remarks) OR UPDATE(CreatedBy) OR UPDATE(CreatedAtUtc)
    THROW 50011, N'A ShowTaxRule version can only be closed (EffectiveToUtc).', 1;
END;`,
  },
];

module.exports = {
  async up(queryInterface) {
    for (const t of TRIGGERS) {
      if (!(await objectExists(queryInterface, t.name))) await run(queryInterface, t.sql);
    }
  },

  async down(queryInterface) {
    for (const t of TRIGGERS) {
      if (await objectExists(queryInterface, t.name)) await run(queryInterface, `DROP TRIGGER ${t.name};`);
    }
  },
};
