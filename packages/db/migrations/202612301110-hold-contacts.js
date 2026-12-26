'use strict';
// For the daily job that blanks the contact details of holds that ended without a booking (D140,
// services/booking/src/jobs/purge.js). A blanked hold leaves the index, so no later run reads it again. Across
// companies, like the other job indexes. An index only: no data is touched, so down() may drop it.
const { createIndex, indexExists, run } = require('../src/migrationHelpers');

const TABLE = 'dbo.SeatHold';
const INDEX = 'IX_SeatHold_EndedAtUtc_Contact';

module.exports = {
  async up(queryInterface) {
    await createIndex(
      queryInterface,
      TABLE,
      INDEX,
      "CREATE INDEX IX_SeatHold_EndedAtUtc_Contact ON dbo.SeatHold (EndedAtUtc) INCLUDE (TenantId) WHERE CustomerMobile IS NOT NULL AND Status IN ('RELEASED', 'EXPIRED');",
    );
  },

  async down(queryInterface) {
    if (await indexExists(queryInterface, TABLE, INDEX))
      await run(queryInterface, 'DROP INDEX IX_SeatHold_EndedAtUtc_Contact ON dbo.SeatHold;');
  },
};
