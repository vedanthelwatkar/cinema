'use strict';
// Film rebates (scope v2 3.5; docs/backoffice.md → Movies → Rebates, D86): per state and period a
// TAX_FREE flag or a TAX_REBATE rate in basis points. Periods of one state never overlap (service
// check under the movie's row lock; the unique key stops two starting on the same day). Tenant
// table joined to sec.TenantPolicy in the same transaction. Adds a table: down() refuses.
const { createTenantTable } = require('../src/migrationHelpers');

const MOVIE_REBATE = `CREATE TABLE dbo.MovieRebate (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieId INT NOT NULL,
        StateId INT NOT NULL,
        BenefitType VARCHAR(10) NOT NULL,
        RebateBp SMALLINT NULL,
        FromDate DATE NOT NULL,
        ToDate DATE NULL,
        NotificationRef NVARCHAR(100) NULL,
        Remarks NVARCHAR(300) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieRebate_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_MovieRebate PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieRebate_TenantId_MovieId_StateId_FromDate UNIQUE (TenantId, MovieId, StateId, FromDate),
        CONSTRAINT FK_MovieRebate_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT FK_MovieRebate_State FOREIGN KEY (StateId) REFERENCES dbo.State (Id),
        CONSTRAINT CK_MovieRebate_Benefit CHECK (
          (BenefitType = 'TAX_FREE' AND RebateBp IS NULL)
          OR (BenefitType = 'TAX_REBATE' AND RebateBp IS NOT NULL AND RebateBp BETWEEN 1 AND 10000)),
        CONSTRAINT CK_MovieRebate_Period CHECK (ToDate IS NULL OR ToDate >= FromDate)
      );`;

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    await createTenantTable(qi, 'dbo.MovieRebate', MOVIE_REBATE);
  },

  async down() {
    throw new Error(
      '202612221300-movie-rebate: down() refuses to drop MovieRebate (film rebate records, any row count)',
    );
  },
};
