'use strict';
// The public show list of a film on one business date, in every cinema (GET /api/booking/shows?movieId). The index
// by film and start time has none of the other columns the list filters on, so each show cost a lookup.
const { createIndex } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    await createIndex(
      queryInterface,
      'dbo.Show',
      'IX_Show_TenantId_MovieId_BusinessDate_Open',
      "CREATE INDEX IX_Show_TenantId_MovieId_BusinessDate_Open ON dbo.Show (TenantId, MovieId, BusinessDate, StartsAtUtc) INCLUDE (CinemaId, EndsAtUtc) WHERE Status = 'OPEN';",
    );
  },

  async down() {
    throw new Error('202612301050-film-shows-index: down() is not needed; the index holds no data');
  },
};
