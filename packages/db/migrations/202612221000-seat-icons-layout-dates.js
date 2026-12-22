'use strict';
// Scope v2, cinema and screens (D73, D80; docs/backoffice.md → Screens & seat layout):
// - SeatCategory.ShowOnline: whether the category is offered on online channels (default on).
// - SeatCategory.IconImage + IconSha256: the seat icon stored in the database, so POS, website
//   and partners show the same icon (D80). The service stores a re-encoded WebP of at most 64 KB;
//   the hash is the HTTP ETag. Both set or both NULL.
// - ScreenLayout.EffectiveFromDate / EffectiveToDate: a published version applies to show dates
//   in [from, to] (cinema-local business dates; to NULL = open-ended). Publishing a new version
//   closes the previous one the day before. Drafts carry neither.
// Backfill: published versions get from = their publish date (UTC date; no shows exist yet), to =
// the day before the next version's from (or that same day when two were published on one day).
// Adds columns and constraints only: down() refuses.
const {
  columnExists,
  run,
  runBypassed,
  addCheckedConstraint,
  createIndex,
} = require('../src/migrationHelpers');

const BACKFILL = `
WITH v AS (
  SELECT Id, CAST(PublishedAtUtc AS DATE) AS FromDate,
         LEAD(CAST(PublishedAtUtc AS DATE)) OVER (PARTITION BY TenantId, ScreenId ORDER BY Version) AS NextFrom
  FROM dbo.ScreenLayout
  WHERE Status = 'PUBLISHED'
)
UPDATE l SET
  EffectiveFromDate = v.FromDate,
  EffectiveToDate = CASE
    WHEN v.NextFrom IS NULL THEN NULL
    WHEN v.NextFrom > v.FromDate THEN DATEADD(DAY, -1, v.NextFrom)
    ELSE v.FromDate END
FROM dbo.ScreenLayout l JOIN v ON v.Id = l.Id
WHERE l.EffectiveFromDate IS NULL;`;

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    if (!(await columnExists(qi, 'dbo.SeatCategory', 'ShowOnline')))
      // A constant default on a new NOT NULL column is metadata-only: no rows are rewritten.
      await run(
        qi,
        'ALTER TABLE dbo.SeatCategory ADD ShowOnline BIT NOT NULL CONSTRAINT DF_SeatCategory_ShowOnline DEFAULT 1;',
      );
    if (!(await columnExists(qi, 'dbo.SeatCategory', 'IconImage')))
      await run(
        qi,
        'ALTER TABLE dbo.SeatCategory ADD IconImage VARBINARY(MAX) NULL, IconSha256 CHAR(64) NULL;',
      );
    await addCheckedConstraint(qi, {
      table: 'dbo.SeatCategory',
      name: 'CK_SeatCategory_Icon',
      badWhere:
        "(IconImage IS NULL AND IconSha256 IS NOT NULL) OR (IconImage IS NOT NULL AND (IconSha256 IS NULL OR DATALENGTH(IconImage) NOT BETWEEN 1 AND 65536 OR IconSha256 NOT LIKE REPLICATE('[0-9a-f]', 64) COLLATE Latin1_General_BIN2))",
      sql: "ALTER TABLE dbo.SeatCategory ADD CONSTRAINT CK_SeatCategory_Icon CHECK ((IconImage IS NULL AND IconSha256 IS NULL) OR (IconImage IS NOT NULL AND DATALENGTH(IconImage) BETWEEN 1 AND 65536 AND IconSha256 LIKE REPLICATE('[0-9a-f]', 64) COLLATE Latin1_General_BIN2));",
    });

    if (!(await columnExists(qi, 'dbo.ScreenLayout', 'EffectiveFromDate')))
      await run(
        qi,
        'ALTER TABLE dbo.ScreenLayout ADD EffectiveFromDate DATE NULL, EffectiveToDate DATE NULL;',
      );
    await runBypassed(qi, BACKFILL);
    await addCheckedConstraint(qi, {
      table: 'dbo.ScreenLayout',
      name: 'CK_ScreenLayout_Effective',
      badWhere:
        "(Status = 'DRAFT' AND (EffectiveFromDate IS NOT NULL OR EffectiveToDate IS NOT NULL)) OR (Status = 'PUBLISHED' AND EffectiveFromDate IS NULL) OR EffectiveToDate < EffectiveFromDate",
      sql: "ALTER TABLE dbo.ScreenLayout ADD CONSTRAINT CK_ScreenLayout_Effective CHECK ((Status = 'DRAFT' AND EffectiveFromDate IS NULL AND EffectiveToDate IS NULL) OR (Status = 'PUBLISHED' AND EffectiveFromDate IS NOT NULL AND (EffectiveToDate IS NULL OR EffectiveToDate >= EffectiveFromDate)));",
    });
    // Show creation picks the highest version whose range holds the show's business date (ranges
    // overlap only when a version was republished on its own start date, D81). The query must
    // write Status = 'PUBLISHED' as a literal for this filtered index to apply.
    await createIndex(
      qi,
      'dbo.ScreenLayout',
      'IX_ScreenLayout_TenantId_ScreenId_EffectiveFromDate_Published',
      "CREATE INDEX IX_ScreenLayout_TenantId_ScreenId_EffectiveFromDate_Published ON dbo.ScreenLayout (TenantId, ScreenId, EffectiveFromDate) INCLUDE (EffectiveToDate) WHERE Status = 'PUBLISHED';",
    );
  },

  async down() {
    throw new Error(
      '202612221000-seat-icons-layout-dates: down() refuses to drop SeatCategory icons/ShowOnline and layout effective dates',
    );
  },
};
