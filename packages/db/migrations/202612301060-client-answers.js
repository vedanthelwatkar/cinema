'use strict';
// The client's answers of 25 Dec 2026 (D124): seats are held for 10 minutes and a hold can be made longer, a
// limited number of times per partner; every cinema has its usual minutes of trailers and advertisements.
const { addCheckedConstraint, columnExists, run, runBypassed } = require('../src/migrationHelpers');

const COLUMNS = [
  [
    'dbo.SeatHold',
    'ExtensionCount',
    'ALTER TABLE dbo.SeatHold ADD ExtensionCount TINYINT NOT NULL CONSTRAINT DF_SeatHold_ExtensionCount DEFAULT 0;',
  ],
  [
    'dbo.Partner',
    'MaxHoldExtensions',
    'ALTER TABLE dbo.Partner ADD MaxHoldExtensions TINYINT NOT NULL CONSTRAINT DF_Partner_MaxHoldExtensions DEFAULT 1;',
  ],
  [
    'dbo.Cinema',
    'DefaultTrailerMinutes',
    'ALTER TABLE dbo.Cinema ADD DefaultTrailerMinutes SMALLINT NOT NULL CONSTRAINT DF_Cinema_DefaultTrailerMinutes DEFAULT 0;',
  ],
];

// Until now Price3dPaise was the whole price of a 3D show; from here on it is added to the normal price. An old
// value would be charged on top. No database had one when this was written, so none is converted: it stops instead.
const NO_OLD_3D_PRICES = `IF EXISTS (SELECT 1 FROM dbo.ShowPrice WHERE Price3dPaise > 0)
  THROW 50004, N'ShowPrice has 3D prices saved as full prices. Change them to the extra amount or empty them, then re-run.', 1;`;

module.exports = {
  async up(queryInterface) {
    if (!(await columnExists(queryInterface, 'dbo.SeatHold', 'ExtensionCount')))
      await runBypassed(queryInterface, NO_OLD_3D_PRICES);
    for (const [table, column, ddl] of COLUMNS)
      if (!(await columnExists(queryInterface, table, column))) await run(queryInterface, ddl);
    await addCheckedConstraint(queryInterface, {
      table: 'dbo.Partner',
      name: 'CK_Partner_MaxHoldExtensions',
      badWhere: 'MaxHoldExtensions > 20',
      sql: 'ALTER TABLE dbo.Partner ADD CONSTRAINT CK_Partner_MaxHoldExtensions CHECK (MaxHoldExtensions <= 20);',
    });
    // The same range as the show's own trailer minutes (CK_Show_Minutes).
    await addCheckedConstraint(queryInterface, {
      table: 'dbo.Cinema',
      name: 'CK_Cinema_DefaultTrailerMinutes',
      badWhere: 'DefaultTrailerMinutes NOT BETWEEN 0 AND 60',
      sql: 'ALTER TABLE dbo.Cinema ADD CONSTRAINT CK_Cinema_DefaultTrailerMinutes CHECK (DefaultTrailerMinutes BETWEEN 0 AND 60);',
    });
    // Companies made so far carry the old default of 8 minutes; one that chose another time keeps it.
    await runBypassed(
      queryInterface,
      "UPDATE dbo.TenantSetting SET Value = '600', UpdatedAtUtc = SYSUTCDATETIME() WHERE [Key] = 'HOLD_TTL_SECONDS' AND Value = '480';",
    );
  },

  async down() {
    throw new Error('202612301060-client-answers: down() refuses to drop columns that may hold data');
  },
};
