'use strict';
// When online booking closes, the client's way (D126): minutes from the start of the show, negative = before it,
// and possible after it. A cinema has its usual number, a new show starts with it.
const { addCheckedConstraint, columnExists, run, runBypassed } = require('../src/migrationHelpers');

// One transaction: the old column counted the other way, so its name and its values change together.
const TURN_SIGN = `ALTER TABLE dbo.Show DROP CONSTRAINT CK_Show_BookingWindow, DF_Show_BookingClosesMinutesBefore;
  EXEC sp_rename N'dbo.Show.BookingClosesMinutesBefore', N'BookingClosesMinutes', N'COLUMN';
  EXEC(N'UPDATE dbo.Show SET BookingClosesMinutes = 0 - BookingClosesMinutes;
    ALTER TABLE dbo.Show ADD CONSTRAINT DF_Show_BookingClosesMinutes DEFAULT -10 FOR BookingClosesMinutes,
      CONSTRAINT CK_Show_BookingWindow CHECK (BookingClosesMinutes BETWEEN -1440 AND 1440
        AND (BookingOpensAtUtc IS NULL OR BookingOpensAtUtc < StartsAtUtc));');`;

module.exports = {
  async up(queryInterface) {
    if (await columnExists(queryInterface, 'dbo.Show', 'BookingClosesMinutesBefore'))
      await runBypassed(queryInterface, TURN_SIGN);
    if (!(await columnExists(queryInterface, 'dbo.Cinema', 'DefaultBookingClosesMinutes')))
      await run(
        queryInterface,
        'ALTER TABLE dbo.Cinema ADD DefaultBookingClosesMinutes SMALLINT NOT NULL CONSTRAINT DF_Cinema_DefaultBookingClosesMinutes DEFAULT -10;',
      );
    await addCheckedConstraint(queryInterface, {
      table: 'dbo.Cinema',
      name: 'CK_Cinema_DefaultBookingClosesMinutes',
      badWhere: 'DefaultBookingClosesMinutes NOT BETWEEN -1440 AND 1440',
      sql: 'ALTER TABLE dbo.Cinema ADD CONSTRAINT CK_Cinema_DefaultBookingClosesMinutes CHECK (DefaultBookingClosesMinutes BETWEEN -1440 AND 1440);',
    });
  },

  async down() {
    throw new Error('202612301070-booking-close: down() refuses to drop a column that may hold data');
  },
};
