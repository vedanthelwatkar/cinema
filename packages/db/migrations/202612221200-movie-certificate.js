'use strict';
// Film censor certificate (scope v2 G9; docs/backoffice.md → Movies → Censor certificate):
// at most one per movie. The PDF is a private upload (entity `movie-certificate`), served only
// by the authenticated download route with Movies:edit. Tenant table joined to sec.TenantPolicy
// in the same transaction. Adds a table: down() refuses.
const { createTenantTable } = require('../src/migrationHelpers');

const MOVIE_CERTIFICATE = `CREATE TABLE dbo.MovieCertificate (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieId INT NOT NULL,
        CertificateNumber NVARCHAR(50) NOT NULL,
        IssuedOn DATE NULL,
        FilePath VARCHAR(200) NOT NULL,
        FileName NVARCHAR(150) NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieCertificate_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieCertificate_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        CONSTRAINT PK_MovieCertificate PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieCertificate_TenantId_MovieId UNIQUE (TenantId, MovieId),
        CONSTRAINT UQ_MovieCertificate_TenantId_FilePath UNIQUE (TenantId, FilePath),
        CONSTRAINT FK_MovieCertificate_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT CK_MovieCertificate_CertificateNumber CHECK (LEN(CertificateNumber) >= 1),
        CONSTRAINT CK_MovieCertificate_FileName CHECK (LEN(FileName) >= 1)
      );`;

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    await createTenantTable(qi, 'dbo.MovieCertificate', MOVIE_CERTIFICATE);
  },

  async down() {
    throw new Error(
      '202612221200-movie-certificate: down() refuses to drop MovieCertificate (certificate records and their files, any row count)',
    );
  },
};
