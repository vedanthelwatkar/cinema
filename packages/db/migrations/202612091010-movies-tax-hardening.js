'use strict';
// Follow-up to 202612081000-movies and 202612091000-tax-policies (migration review):
// - indexes for the two tenant-parent FKs that no index led with (cinema / sales channel
//   "in use" checks and Week 4 show logic scan by them);
// - the GSTIN pattern check the other GSTIN columns already have;
// - a published policy with LBET on must carry a rate mode, a method and (if FIXED) a rate;
//   a draft carries no publish stamp;
// - filtered unique indexes renamed to the UQ_ convention.
const { run, createIndex, addConstraint, indexExists } = require('../src/migrationHelpers');

// Re-runnable: an earlier migration re-run after this one recreates the old name (its guard checks the
// old name), so when both exist the old copy is dropped instead of keeping a duplicate index.
async function renameIndex(qi, table, from, to) {
  if (!(await indexExists(qi, table, from))) return;
  if (await indexExists(qi, table, to)) await run(qi, `DROP INDEX [${from}] ON ${table};`);
  else await run(qi, `EXEC sp_rename N'${table}.${from}', N'${to}', N'INDEX';`);
}

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    await createIndex(
      qi,
      'dbo.MovieSalesChannel',
      'IX_MovieSalesChannel_TenantId_SalesChannelId',
      'CREATE INDEX IX_MovieSalesChannel_TenantId_SalesChannelId ON dbo.MovieSalesChannel (TenantId, SalesChannelId);',
    );
    await createIndex(
      qi,
      'dbo.MovieCinemaSetting',
      'IX_MovieCinemaSetting_TenantId_CinemaId',
      'CREATE INDEX IX_MovieCinemaSetting_TenantId_CinemaId ON dbo.MovieCinemaSetting (TenantId, CinemaId);',
    );
    await addConstraint(
      qi,
      'CK_Distributor_Gstin',
      "ALTER TABLE dbo.Distributor ADD CONSTRAINT CK_Distributor_Gstin CHECK (Gstin IS NULL OR Gstin LIKE '[0-9][0-9][A-Z][A-Z][A-Z][A-Z][A-Z][0-9][0-9][0-9][0-9][A-Z][1-9A-Z]Z[0-9A-Z]' COLLATE Latin1_General_BIN2);",
    );
    await addConstraint(
      qi,
      'CK_TaxPolicy_LbetComplete',
      "ALTER TABLE dbo.TaxPolicy ADD CONSTRAINT CK_TaxPolicy_LbetComplete CHECK (Status = 'DRAFT' OR LbetEnabled = 0 OR (LbetRateMode IS NOT NULL AND LbetMethod IS NOT NULL AND (LbetRateMode <> 'FIXED' OR LbetFixedRateBp IS NOT NULL)));",
    );
    await addConstraint(
      qi,
      'CK_TaxPolicy_DraftUnstamped',
      "ALTER TABLE dbo.TaxPolicy ADD CONSTRAINT CK_TaxPolicy_DraftUnstamped CHECK (Status = 'PUBLISHED' OR PublishedAtUtc IS NULL);",
    );
    await renameIndex(
      qi,
      'dbo.MovieMedia',
      'UX_MovieMedia_TenantId_MovieId_MediaType_Single',
      'UQ_MovieMedia_TenantId_MovieId_MediaType',
    );
    await renameIndex(
      qi,
      'dbo.TaxPolicy',
      'UX_TaxPolicy_TenantId_Scope_StateId_Draft',
      'UQ_TaxPolicy_TenantId_Scope_StateId_Draft',
    );
  },

  async down() {
    // Indexes, check constraints and names only; nothing to undo that holds data. Leave them in place.
  },
};
