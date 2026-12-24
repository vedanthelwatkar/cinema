'use strict';
// The closing and house-seat jobs look for shows on sale across every company, every few minutes. Like the
// other job indexes it doesn't start with TenantId; only shows on sale are in it, so it stays small.
const { createIndex } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    await createIndex(
      queryInterface,
      'dbo.Show',
      'IX_Show_StartsAtUtc_Open',
      "CREATE INDEX IX_Show_StartsAtUtc_Open ON dbo.Show (StartsAtUtc) INCLUDE (TenantId, CinemaId, ScreenId, BusinessDate, EndsAtUtc, HouseSeatsReleasedAtUtc) WHERE Status = 'OPEN';",
    );
  },

  async down() {
    throw new Error('202612301020-open-shows-index: down() is not needed; the index holds no data');
  },
};
