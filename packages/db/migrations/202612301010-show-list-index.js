'use strict';
// The schedule of a cinema for a range of business dates (GET /api/admin/shows): the day and week view.
const { createIndex } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    await createIndex(
      queryInterface,
      'dbo.Show',
      'IX_Show_TenantId_CinemaId_BusinessDate',
      'CREATE INDEX IX_Show_TenantId_CinemaId_BusinessDate ON dbo.Show (TenantId, CinemaId, BusinessDate, StartsAtUtc) INCLUDE (ScreenId, MovieId, Status);',
    );
  },

  async down() {
    throw new Error('202612301010-show-list-index: down() is not needed; the index holds no data');
  },
};
