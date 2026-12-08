'use strict';
// Movies (docs/backoffice.md → Movies, docs/database.md → Movies): Distributor and Person
// masters, Movie (generic master columns) and its tab tables, each saved as a whole list
// against the movie's RowVersion. Standard master columns; UQ (TenantId, Id) so children
// reference parents through composite FKs (a child can only point at its own tenant's rows).
// Every table joins sec.TenantPolicy here. Global refs (Language, Genre, CensorRating,
// MovieFormat, SoundFormat, State) are plain FKs.
// The child for a movie's allowed video formats is MovieVideoFormat: "MovieFormat" is the
// global 2D/3D/IMAX master.
const { createTable, createIndex, addTenantRls, dropTablesIfEmpty } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTable(
      qi,
      'dbo.Distributor',
      `CREATE TABLE dbo.Distributor (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Name NVARCHAR(150) NOT NULL,
        Gstin CHAR(15) NULL,
        ContactName NVARCHAR(100) NULL,
        ContactEmail NVARCHAR(254) NULL,
        ContactPhone VARCHAR(15) NULL,
        AddressLine NVARCHAR(300) NULL,
        StateId INT NULL,
        Remarks NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Distributor_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Distributor_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Distributor_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Distributor PRIMARY KEY (Id),
        CONSTRAINT UQ_Distributor_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Distributor_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT UQ_Distributor_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_Distributor_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_Distributor_State FOREIGN KEY (StateId) REFERENCES dbo.State (Id),
        CONSTRAINT CK_Distributor_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1)
      );`,
    );
    await addTenantRls(qi, 'dbo.Distributor');

    await createTable(
      qi,
      'dbo.Person',
      `CREATE TABLE dbo.Person (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Name NVARCHAR(150) NOT NULL,
        PhotoPath NVARCHAR(200) NULL,
        Bio NVARCHAR(1000) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Person_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Person_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Person_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Person PRIMARY KEY (Id),
        CONSTRAINT UQ_Person_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Person_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT FK_Person_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_Person_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1)
      );`,
    );
    await createIndex(
      qi,
      'dbo.Person',
      'IX_Person_TenantId_Name',
      'CREATE INDEX IX_Person_TenantId_Name ON dbo.Person (TenantId, Name);',
    );
    await addTenantRls(qi, 'dbo.Person');

    await createTable(
      qi,
      'dbo.Movie',
      `CREATE TABLE dbo.Movie (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Title NVARCHAR(200) NOT NULL,
        OriginalTitle NVARCHAR(200) NULL,
        TagLine NVARCHAR(200) NULL,
        Synopsis NVARCHAR(1000) NULL,
        DurationMinutes SMALLINT NOT NULL,
        IntervalMinutes SMALLINT NOT NULL CONSTRAINT DF_Movie_IntervalMinutes DEFAULT 15,
        EndCreditMinutes SMALLINT NULL,
        CensorRatingId INT NOT NULL,
        ReleaseDate DATE NOT NULL,
        FilmType VARCHAR(20) NOT NULL,
        DisplayOrder INT NOT NULL CONSTRAINT DF_Movie_DisplayOrder DEFAULT 0,
        TrailerUrl NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Movie_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Movie_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Movie_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Movie PRIMARY KEY (Id),
        CONSTRAINT UQ_Movie_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Movie_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT FK_Movie_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_Movie_CensorRating FOREIGN KEY (CensorRatingId) REFERENCES dbo.CensorRating (Id),
        CONSTRAINT CK_Movie_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1),
        CONSTRAINT CK_Movie_DurationMinutes CHECK (DurationMinutes BETWEEN 1 AND 600),
        CONSTRAINT CK_Movie_IntervalMinutes CHECK (IntervalMinutes BETWEEN 0 AND 60),
        CONSTRAINT CK_Movie_EndCreditMinutes CHECK (EndCreditMinutes IS NULL OR EndCreditMinutes BETWEEN 0 AND 60),
        CONSTRAINT CK_Movie_FilmType CHECK (FilmType IN ('REGIONAL', 'HOLLYWOOD', 'OTHERS')),
        CONSTRAINT CK_Movie_TrailerUrl CHECK (TrailerUrl IS NULL OR TrailerUrl LIKE 'https://_%')
      );`,
    );
    await createIndex(
      qi,
      'dbo.Movie',
      'IX_Movie_TenantId_ReleaseDate',
      'CREATE INDEX IX_Movie_TenantId_ReleaseDate ON dbo.Movie (TenantId, ReleaseDate) INCLUDE (Title, IsActive);',
    );
    await createIndex(
      qi,
      'dbo.Movie',
      'IX_Movie_TenantId_Title',
      'CREATE INDEX IX_Movie_TenantId_Title ON dbo.Movie (TenantId, Title);',
    );
    await addTenantRls(qi, 'dbo.Movie');

    await createTable(
      qi,
      'dbo.MovieLanguage',
      `CREATE TABLE dbo.MovieLanguage (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieId INT NOT NULL,
        LanguageId INT NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_MovieLanguage_SortOrder DEFAULT 0,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieLanguage_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_MovieLanguage PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieLanguage_TenantId_MovieId_LanguageId UNIQUE (TenantId, MovieId, LanguageId),
        CONSTRAINT FK_MovieLanguage_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT FK_MovieLanguage_Language FOREIGN KEY (LanguageId) REFERENCES dbo.Language (Id)
      );`,
    );
    await addTenantRls(qi, 'dbo.MovieLanguage');

    await createTable(
      qi,
      'dbo.MovieGenre',
      `CREATE TABLE dbo.MovieGenre (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieId INT NOT NULL,
        GenreId INT NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_MovieGenre_SortOrder DEFAULT 0,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieGenre_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_MovieGenre PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieGenre_TenantId_MovieId_GenreId UNIQUE (TenantId, MovieId, GenreId),
        CONSTRAINT FK_MovieGenre_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT FK_MovieGenre_Genre FOREIGN KEY (GenreId) REFERENCES dbo.Genre (Id)
      );`,
    );
    await addTenantRls(qi, 'dbo.MovieGenre');

    await createTable(
      qi,
      'dbo.MovieVideoFormat',
      `CREATE TABLE dbo.MovieVideoFormat (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieId INT NOT NULL,
        MovieFormatId INT NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_MovieVideoFormat_SortOrder DEFAULT 0,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieVideoFormat_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_MovieVideoFormat PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieVideoFormat_TenantId_MovieId_MovieFormatId UNIQUE (TenantId, MovieId, MovieFormatId),
        CONSTRAINT FK_MovieVideoFormat_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT FK_MovieVideoFormat_MovieFormat FOREIGN KEY (MovieFormatId) REFERENCES dbo.MovieFormat (Id)
      );`,
    );
    await addTenantRls(qi, 'dbo.MovieVideoFormat');

    await createTable(
      qi,
      'dbo.MovieSoundFormat',
      `CREATE TABLE dbo.MovieSoundFormat (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieId INT NOT NULL,
        SoundFormatId INT NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_MovieSoundFormat_SortOrder DEFAULT 0,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieSoundFormat_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_MovieSoundFormat PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieSoundFormat_TenantId_MovieId_SoundFormatId UNIQUE (TenantId, MovieId, SoundFormatId),
        CONSTRAINT FK_MovieSoundFormat_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT FK_MovieSoundFormat_SoundFormat FOREIGN KEY (SoundFormatId) REFERENCES dbo.SoundFormat (Id)
      );`,
    );
    await addTenantRls(qi, 'dbo.MovieSoundFormat');

    await createTable(
      qi,
      'dbo.MovieCredit',
      `CREATE TABLE dbo.MovieCredit (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieId INT NOT NULL,
        PersonId INT NOT NULL,
        CreditType VARCHAR(20) NOT NULL,
        CharacterName NVARCHAR(100) NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_MovieCredit_SortOrder DEFAULT 0,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieCredit_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_MovieCredit PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieCredit_TenantId_MovieId_PersonId_CreditType UNIQUE (TenantId, MovieId, PersonId, CreditType),
        CONSTRAINT FK_MovieCredit_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT FK_MovieCredit_Person FOREIGN KEY (TenantId, PersonId) REFERENCES dbo.Person (TenantId, Id),
        CONSTRAINT CK_MovieCredit_CreditType CHECK (CreditType IN ('ACTOR', 'DIRECTOR', 'PRODUCER', 'WRITER', 'MUSIC', 'CINEMATOGRAPHER', 'EDITOR', 'CREW')),
        CONSTRAINT CK_MovieCredit_CharacterName CHECK (CharacterName IS NULL OR CreditType = 'ACTOR')
      );`,
    );
    await createIndex(
      qi,
      'dbo.MovieCredit',
      'IX_MovieCredit_TenantId_PersonId',
      'CREATE INDEX IX_MovieCredit_TenantId_PersonId ON dbo.MovieCredit (TenantId, PersonId);',
    );
    await addTenantRls(qi, 'dbo.MovieCredit');

    await createTable(
      qi,
      'dbo.MovieDistributor',
      `CREATE TABLE dbo.MovieDistributor (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieId INT NOT NULL,
        DistributorId INT NOT NULL,
        FilmTerritoryId INT NOT NULL,
        FromDate DATE NOT NULL,
        ToDate DATE NULL,
        AgreementPath NVARCHAR(200) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieDistributor_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_MovieDistributor PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieDistributor_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_MovieDistributor_TenantId_MovieId_FilmTerritoryId_FromDate UNIQUE (TenantId, MovieId, FilmTerritoryId, FromDate),
        CONSTRAINT FK_MovieDistributor_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT FK_MovieDistributor_Distributor FOREIGN KEY (TenantId, DistributorId) REFERENCES dbo.Distributor (TenantId, Id),
        CONSTRAINT FK_MovieDistributor_FilmTerritory FOREIGN KEY (TenantId, FilmTerritoryId) REFERENCES dbo.FilmTerritory (TenantId, Id),
        CONSTRAINT CK_MovieDistributor_Dates CHECK (ToDate IS NULL OR ToDate >= FromDate)
      );`,
    );
    await createIndex(
      qi,
      'dbo.MovieDistributor',
      'IX_MovieDistributor_TenantId_DistributorId',
      'CREATE INDEX IX_MovieDistributor_TenantId_DistributorId ON dbo.MovieDistributor (TenantId, DistributorId);',
    );
    await createIndex(
      qi,
      'dbo.MovieDistributor',
      'IX_MovieDistributor_TenantId_FilmTerritoryId',
      'CREATE INDEX IX_MovieDistributor_TenantId_FilmTerritoryId ON dbo.MovieDistributor (TenantId, FilmTerritoryId);',
    );
    await addTenantRls(qi, 'dbo.MovieDistributor');

    await createTable(
      qi,
      'dbo.MovieShareTerm',
      `CREATE TABLE dbo.MovieShareTerm (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieDistributorId INT NOT NULL,
        WeekNo TINYINT NOT NULL,
        ShareBp SMALLINT NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieShareTerm_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_MovieShareTerm PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieShareTerm_TenantId_MovieDistributorId_WeekNo UNIQUE (TenantId, MovieDistributorId, WeekNo),
        CONSTRAINT FK_MovieShareTerm_MovieDistributor FOREIGN KEY (TenantId, MovieDistributorId) REFERENCES dbo.MovieDistributor (TenantId, Id),
        CONSTRAINT CK_MovieShareTerm_WeekNo CHECK (WeekNo BETWEEN 0 AND 52),
        CONSTRAINT CK_MovieShareTerm_ShareBp CHECK (ShareBp BETWEEN 0 AND 10000)
      );`,
    );
    await addTenantRls(qi, 'dbo.MovieShareTerm');

    await createTable(
      qi,
      'dbo.MovieMedia',
      `CREATE TABLE dbo.MovieMedia (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieId INT NOT NULL,
        MediaType VARCHAR(10) NOT NULL,
        FilePath NVARCHAR(200) NOT NULL,
        SortOrder SMALLINT NOT NULL CONSTRAINT DF_MovieMedia_SortOrder DEFAULT 0,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieMedia_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_MovieMedia PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieMedia_TenantId_MovieId_FilePath UNIQUE (TenantId, MovieId, FilePath),
        CONSTRAINT FK_MovieMedia_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT CK_MovieMedia_MediaType CHECK (MediaType IN ('POSTER', 'BANNER', 'STILL'))
      );`,
    );
    await createIndex(
      qi,
      'dbo.MovieMedia',
      'UX_MovieMedia_TenantId_MovieId_MediaType_Single',
      "CREATE UNIQUE INDEX UX_MovieMedia_TenantId_MovieId_MediaType_Single ON dbo.MovieMedia (TenantId, MovieId, MediaType) WHERE MediaType IN ('POSTER', 'BANNER');",
    );
    await addTenantRls(qi, 'dbo.MovieMedia');

    await createTable(
      qi,
      'dbo.MovieSalesChannel',
      `CREATE TABLE dbo.MovieSalesChannel (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieId INT NOT NULL,
        SalesChannelId INT NOT NULL,
        IsAllowed BIT NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieSalesChannel_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_MovieSalesChannel PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieSalesChannel_TenantId_MovieId_SalesChannelId UNIQUE (TenantId, MovieId, SalesChannelId),
        CONSTRAINT FK_MovieSalesChannel_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT FK_MovieSalesChannel_SalesChannel FOREIGN KEY (TenantId, SalesChannelId) REFERENCES dbo.SalesChannel (TenantId, Id)
      );`,
    );
    await addTenantRls(qi, 'dbo.MovieSalesChannel');

    await createTable(
      qi,
      'dbo.MovieCinemaSetting',
      `CREATE TABLE dbo.MovieCinemaSetting (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        MovieId INT NOT NULL,
        CinemaId INT NOT NULL,
        IntervalMinutes SMALLINT NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_MovieCinemaSetting_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_MovieCinemaSetting PRIMARY KEY (Id),
        CONSTRAINT UQ_MovieCinemaSetting_TenantId_MovieId_CinemaId UNIQUE (TenantId, MovieId, CinemaId),
        CONSTRAINT FK_MovieCinemaSetting_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT FK_MovieCinemaSetting_Cinema FOREIGN KEY (TenantId, CinemaId) REFERENCES dbo.Cinema (TenantId, Id),
        CONSTRAINT CK_MovieCinemaSetting_IntervalMinutes CHECK (IntervalMinutes BETWEEN 0 AND 60)
      );`,
    );
    await addTenantRls(qi, 'dbo.MovieCinemaSetting');
  },

  async down(queryInterface) {
    await dropTablesIfEmpty(queryInterface, [
      'dbo.MovieCinemaSetting',
      'dbo.MovieSalesChannel',
      'dbo.MovieMedia',
      'dbo.MovieShareTerm',
      'dbo.MovieDistributor',
      'dbo.MovieCredit',
      'dbo.MovieSoundFormat',
      'dbo.MovieVideoFormat',
      'dbo.MovieGenre',
      'dbo.MovieLanguage',
      'dbo.Movie',
      'dbo.Person',
      'dbo.Distributor',
    ]);
  },
};
