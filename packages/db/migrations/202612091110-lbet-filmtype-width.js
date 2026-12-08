'use strict';
// TaxPolicyLbetRate.FilmType to VARCHAR(20), the width every enum column uses (docs/database.md
// → Naming) and the width of Movie.FilmType it mirrors. Widening keeps every value and the unique
// key; only the column's own rule is dropped around the ALTER and put back unchanged. Each step
// has its own guard, so a run interrupted between the ALTER and the ADD finishes on the next run
// instead of leaving the column without its rule.
const { run, scalar, objectExists, addConstraint } = require('../src/migrationHelpers');

const RULE = 'CK_TaxPolicyLbetRate_FilmType';

const widthOf = (qi) =>
  scalar(
    qi,
    "SELECT max_length FROM sys.columns WHERE object_id = OBJECT_ID(N'[dbo].[TaxPolicyLbetRate]') AND name = N'FilmType'",
  );

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    if (Number(await widthOf(qi)) < 20) {
      if (await objectExists(qi, RULE))
        await run(qi, 'ALTER TABLE dbo.TaxPolicyLbetRate DROP CONSTRAINT CK_TaxPolicyLbetRate_FilmType;');
      await run(qi, 'ALTER TABLE dbo.TaxPolicyLbetRate ALTER COLUMN FilmType VARCHAR(20) NOT NULL;');
    }
    await addConstraint(
      qi,
      RULE,
      "ALTER TABLE dbo.TaxPolicyLbetRate ADD CONSTRAINT CK_TaxPolicyLbetRate_FilmType CHECK (FilmType IN ('REGIONAL', 'HOLLYWOOD', 'OTHERS'));",
    );
  },

  async down() {
    // Narrowing could truncate data: leave the wider column in place.
  },
};
