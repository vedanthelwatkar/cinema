'use strict';
// So the clean-up jobs never read the same old rows again (D128): a show whose seats are gone and a visitor's session
// that must stay each get a mark, and the job's index holds only rows without it. Also the index for a cinema's shows
// on sale, and the links of the first weeks that were never sent (D95) can't be sent any more.
const { columnExists, createIndex, indexExists, run, runBypassed } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    if (!(await columnExists(queryInterface, 'dbo.Show', 'SeatsPurgedAtUtc')))
      await run(queryInterface, 'ALTER TABLE dbo.Show ADD SeatsPurgedAtUtc DATETIME2(3) NULL;');
    // Across companies, like the other job indexes. A draft has no seats and can still get a new date.
    await createIndex(
      queryInterface,
      'dbo.Show',
      'IX_Show_EndsAtUtc_NotPurged',
      "CREATE INDEX IX_Show_EndsAtUtc_NotPurged ON dbo.Show (EndsAtUtc) INCLUDE (TenantId) WHERE SeatsPurgedAtUtc IS NULL AND Status <> 'DRAFT';",
    );

    if (!(await columnExists(queryInterface, 'dbo.GuestSession', 'IsKept')))
      await run(
        queryInterface,
        'ALTER TABLE dbo.GuestSession ADD IsKept BIT NOT NULL CONSTRAINT DF_GuestSession_IsKept DEFAULT 0;',
      );
    await createIndex(
      queryInterface,
      'dbo.GuestSession',
      'IX_GuestSession_ExpiresAtUtc_NotKept',
      'CREATE INDEX IX_GuestSession_ExpiresAtUtc_NotKept ON dbo.GuestSession (ExpiresAtUtc) INCLUDE (TenantId) WHERE IsKept = 0;',
    );
    if (await indexExists(queryInterface, 'dbo.GuestSession', 'IX_GuestSession_ExpiresAtUtc'))
      await run(queryInterface, 'DROP INDEX IX_GuestSession_ExpiresAtUtc ON dbo.GuestSession;');

    await createIndex(
      queryInterface,
      'dbo.Show',
      'IX_Show_TenantId_CinemaId_BusinessDate_Open',
      "CREATE INDEX IX_Show_TenantId_CinemaId_BusinessDate_Open ON dbo.Show (TenantId, CinemaId, BusinessDate, StartsAtUtc) INCLUDE (MovieId, EndsAtUtc) WHERE Status = 'OPEN';",
    );

    await runBypassed(
      queryInterface,
      `UPDATE dbo.EmailOutbox
          SET Status = 'FAILED', LastError = N'Never sent: staff get no links by email (D95)', UpdatedAtUtc = SYSUTCDATETIME()
        WHERE Status = 'PENDING' AND TemplateKey IN ('USER_INVITE', 'PASSWORD_RESET');`,
    );
  },

  async down() {
    throw new Error('202612301080-old-rows: down() refuses to drop columns that hold data');
  },
};
