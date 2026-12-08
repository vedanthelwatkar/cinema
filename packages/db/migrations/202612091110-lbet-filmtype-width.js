'use strict';
// TaxPolicyLbetRate.FilmType to VARCHAR(20), the width every enum column uses (docs/database.md
// → Naming) and the width of Movie.FilmType it mirrors. Widening keeps every value and the unique
// key; only the column's own rule must be dropped around the ALTER and put back unchanged.
const { run, scalar } = require('../src/migrationHelpers');

const widthOf = (qi) =>
  scalar(
    qi,
    "SELECT max_length FROM sys.columns WHERE object_id = OBJECT_ID(N'[dbo].[TaxPolicyLbetRate]') AND name = N'FilmType'",
  );

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    if (Number(await widthOf(qi)) >= 20) return;
    await run(qi, 'ALTER TABLE dbo.TaxPolicyLbetRate DROP CONSTRAINT CK_TaxPolicyLbetRate_FilmType;');
    await run(qi, 'ALTER TABLE dbo.TaxPolicyLbetRate ALTER COLUMN FilmType VARCHAR(20) NOT NULL;');
    await run(
      qi,
      "ALTER TABLE dbo.TaxPolicyLbetRate ADD CONSTRAINT CK_TaxPolicyLbetRate_FilmType CHECK (FilmType IN ('REGIONAL', 'HOLLYWOOD', 'OTHERS'));",
    );
  },

  async down() {
    // Narrowing could truncate data: leave the wider column in place.
  },
};
