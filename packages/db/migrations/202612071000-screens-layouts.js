'use strict';
// Screens and versioned seat layouts (docs/database.md → Cinema & screens; docs/backoffice.md →
// Screens & seat layout; mockup ScreenCategory_Layout). Screen + its supported movie formats,
// ScreenLayout versions (one DRAFT and one current per screen, filtered unique indexes), Seat
// (BIGINT, carries ScreenId so blocks are tied to their screen by FK), SeatBlock,
// SeatStatusHistory and OnlineSeatRule. Every tenant reference is a composite (TenantId, XId)
// FK and every table joins sec.TenantPolicy here.
const { createTable, createIndex, addTenantRls, dropTablesIfEmpty } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTable(
      qi,
      'dbo.Screen',
      `CREATE TABLE dbo.Screen (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CinemaId INT NOT NULL,
        Code VARCHAR(20) NOT NULL,
        Name NVARCHAR(100) NOT NULL,
        ScreenType VARCHAR(20) NOT NULL,
        Description NVARCHAR(500) NULL,
        WidthMeters DECIMAL(5,2) NULL,
        HeightMeters DECIMAL(5,2) NULL,
        CleaningMinutes SMALLINT NOT NULL CONSTRAINT DF_Screen_CleaningMinutes DEFAULT 15,
        Capacity SMALLINT NOT NULL CONSTRAINT DF_Screen_Capacity DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_Screen_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Screen_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Screen_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Screen PRIMARY KEY (Id),
        CONSTRAINT UQ_Screen_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Screen_TenantId_CinemaId_Code UNIQUE (TenantId, CinemaId, Code),
        CONSTRAINT UQ_Screen_TenantId_CinemaId_Name UNIQUE (TenantId, CinemaId, Name),
        CONSTRAINT FK_Screen_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_Screen_Cinema FOREIGN KEY (TenantId, CinemaId) REFERENCES dbo.Cinema (TenantId, Id),
        CONSTRAINT CK_Screen_Code CHECK (Code = UPPER(Code) COLLATE Latin1_General_BIN2 AND LEN(Code) >= 1),
        CONSTRAINT CK_Screen_ScreenType CHECK (ScreenType IN ('STANDARD', 'PREMIUM', 'IMAX', '4DX', 'SCREENX', 'OTHER')),
        CONSTRAINT CK_Screen_CleaningMinutes CHECK (CleaningMinutes BETWEEN 0 AND 120),
        CONSTRAINT CK_Screen_Capacity CHECK (Capacity BETWEEN 0 AND 1000),
        CONSTRAINT CK_Screen_Size CHECK ((WidthMeters IS NULL OR WidthMeters > 0) AND (HeightMeters IS NULL OR HeightMeters > 0))
      );`,
    );
    await addTenantRls(qi, 'dbo.Screen');

    await createTable(
      qi,
      'dbo.ScreenFormat',
      `CREATE TABLE dbo.ScreenFormat (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        ScreenId INT NOT NULL,
        MovieFormatId INT NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ScreenFormat_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_ScreenFormat PRIMARY KEY (Id),
        CONSTRAINT UQ_ScreenFormat_TenantId_ScreenId_MovieFormatId UNIQUE (TenantId, ScreenId, MovieFormatId),
        CONSTRAINT FK_ScreenFormat_Screen FOREIGN KEY (TenantId, ScreenId) REFERENCES dbo.Screen (TenantId, Id),
        CONSTRAINT FK_ScreenFormat_MovieFormat FOREIGN KEY (MovieFormatId) REFERENCES dbo.MovieFormat (Id)
      );`,
    );
    await addTenantRls(qi, 'dbo.ScreenFormat');

    // Versions: DRAFT (editable) → PUBLISHED (immutable). IsCurrent marks the version new shows
    // use; at most one DRAFT and one current per screen (filtered unique indexes below).
    await createTable(
      qi,
      'dbo.ScreenLayout',
      `CREATE TABLE dbo.ScreenLayout (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        ScreenId INT NOT NULL,
        Version INT NOT NULL,
        Status VARCHAR(20) NOT NULL,
        IsCurrent BIT NOT NULL CONSTRAINT DF_ScreenLayout_IsCurrent DEFAULT 0,
        GridRows SMALLINT NOT NULL,
        GridCols SMALLINT NOT NULL,
        SeatCount SMALLINT NOT NULL,
        PublishedAtUtc DATETIME2(3) NULL,
        PublishedBy INT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ScreenLayout_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ScreenLayout_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_ScreenLayout PRIMARY KEY (Id),
        CONSTRAINT UQ_ScreenLayout_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_ScreenLayout_TenantId_ScreenId_Id UNIQUE (TenantId, ScreenId, Id),
        CONSTRAINT UQ_ScreenLayout_TenantId_ScreenId_Version UNIQUE (TenantId, ScreenId, Version),
        CONSTRAINT FK_ScreenLayout_Screen FOREIGN KEY (TenantId, ScreenId) REFERENCES dbo.Screen (TenantId, Id),
        CONSTRAINT CK_ScreenLayout_Status CHECK (Status IN ('DRAFT', 'PUBLISHED')),
        CONSTRAINT CK_ScreenLayout_Published CHECK (
          (Status = 'DRAFT' AND IsCurrent = 0 AND PublishedAtUtc IS NULL)
          OR (Status = 'PUBLISHED' AND PublishedAtUtc IS NOT NULL)
        ),
        CONSTRAINT CK_ScreenLayout_Version CHECK (Version >= 1),
        CONSTRAINT CK_ScreenLayout_Grid CHECK (GridRows BETWEEN 1 AND 100 AND GridCols BETWEEN 1 AND 100),
        CONSTRAINT CK_ScreenLayout_SeatCount CHECK (SeatCount BETWEEN 1 AND 1000)
      );`,
    );
    await createIndex(
      qi,
      'dbo.ScreenLayout',
      'UQ_ScreenLayout_TenantId_ScreenId_Draft',
      "CREATE UNIQUE INDEX UQ_ScreenLayout_TenantId_ScreenId_Draft ON dbo.ScreenLayout (TenantId, ScreenId) WHERE Status = 'DRAFT';",
    );
    await createIndex(
      qi,
      'dbo.ScreenLayout',
      'UQ_ScreenLayout_TenantId_ScreenId_Current',
      'CREATE UNIQUE INDEX UQ_ScreenLayout_TenantId_ScreenId_Current ON dbo.ScreenLayout (TenantId, ScreenId) WHERE IsCurrent = 1;',
    );
    await addTenantRls(qi, 'dbo.ScreenLayout');

    // Seats of one layout version. Published versions' seats never change (shows reference them).
    await createTable(
      qi,
      'dbo.Seat',
      `CREATE TABLE dbo.Seat (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        ScreenId INT NOT NULL,
        ScreenLayoutId INT NOT NULL,
        RowLabel VARCHAR(3) NOT NULL,
        SeatNumber SMALLINT NOT NULL,
        Label VARCHAR(10) NOT NULL,
        GridX SMALLINT NOT NULL,
        GridY SMALLINT NOT NULL,
        SeatCategoryId INT NOT NULL,
        SeatType VARCHAR(20) NOT NULL CONSTRAINT DF_Seat_SeatType DEFAULT 'NORMAL',
        CoupleGroup SMALLINT NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Seat_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Seat_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_Seat PRIMARY KEY (Id),
        CONSTRAINT UQ_Seat_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Seat_TenantId_ScreenId_Id UNIQUE (TenantId, ScreenId, Id),
        CONSTRAINT UQ_Seat_TenantId_ScreenLayoutId_Label UNIQUE (TenantId, ScreenLayoutId, Label),
        CONSTRAINT UQ_Seat_TenantId_ScreenLayoutId_GridY_GridX UNIQUE (TenantId, ScreenLayoutId, GridY, GridX),
        CONSTRAINT UQ_Seat_TenantId_ScreenLayoutId_RowLabel_SeatNumber UNIQUE (TenantId, ScreenLayoutId, RowLabel, SeatNumber),
        CONSTRAINT FK_Seat_ScreenLayout FOREIGN KEY (TenantId, ScreenId, ScreenLayoutId) REFERENCES dbo.ScreenLayout (TenantId, ScreenId, Id),
        CONSTRAINT FK_Seat_SeatCategory FOREIGN KEY (TenantId, SeatCategoryId) REFERENCES dbo.SeatCategory (TenantId, Id),
        CONSTRAINT CK_Seat_SeatType CHECK (SeatType IN ('NORMAL', 'WHEELCHAIR', 'COMPANION', 'COUPLE')),
        CONSTRAINT CK_Seat_CoupleGroup CHECK ((SeatType = 'COUPLE' AND CoupleGroup IS NOT NULL) OR (SeatType <> 'COUPLE' AND CoupleGroup IS NULL)),
        CONSTRAINT CK_Seat_Grid CHECK (GridX >= 0 AND GridY >= 0),
        CONSTRAINT CK_Seat_SeatNumber CHECK (SeatNumber BETWEEN 1 AND 999),
        CONSTRAINT CK_Seat_RowLabel CHECK (RowLabel = UPPER(RowLabel) COLLATE Latin1_General_BIN2 AND LEN(RowLabel) >= 1)
      );`,
    );
    // In-use check when a seat category is deactivated.
    await createIndex(
      qi,
      'dbo.Seat',
      'IX_Seat_TenantId_SeatCategoryId',
      'CREATE INDEX IX_Seat_TenantId_SeatCategoryId ON dbo.Seat (TenantId, SeatCategoryId) INCLUDE (ScreenLayoutId);',
    );
    await addTenantRls(qi, 'dbo.Seat');

    // Broken / house / VIP seat blocks. ToUtc NULL = open-ended; ReleasedAtUtc ends it early.
    await createTable(
      qi,
      'dbo.SeatBlock',
      `CREATE TABLE dbo.SeatBlock (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        ScreenId INT NOT NULL,
        SeatId BIGINT NOT NULL,
        Reason VARCHAR(20) NOT NULL,
        FromUtc DATETIME2(3) NOT NULL,
        ToUtc DATETIME2(3) NULL,
        Note NVARCHAR(300) NULL,
        ReleasedAtUtc DATETIME2(3) NULL,
        ReleasedBy INT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_SeatBlock_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_SeatBlock PRIMARY KEY (Id),
        CONSTRAINT UQ_SeatBlock_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_SeatBlock_TenantId_SeatId_Id UNIQUE (TenantId, SeatId, Id),
        CONSTRAINT FK_SeatBlock_Seat FOREIGN KEY (TenantId, ScreenId, SeatId) REFERENCES dbo.Seat (TenantId, ScreenId, Id),
        CONSTRAINT CK_SeatBlock_Reason CHECK (Reason IN ('BROKEN', 'HOUSE', 'VIP')),
        CONSTRAINT CK_SeatBlock_Range CHECK (ToUtc IS NULL OR ToUtc > FromUtc)
      );`,
    );
    await createIndex(
      qi,
      'dbo.SeatBlock',
      'IX_SeatBlock_TenantId_ScreenId_SeatId',
      'CREATE INDEX IX_SeatBlock_TenantId_ScreenId_SeatId ON dbo.SeatBlock (TenantId, ScreenId, SeatId) INCLUDE (FromUtc, ToUtc, ReleasedAtUtc);',
    );
    await addTenantRls(qi, 'dbo.SeatBlock');

    await createTable(
      qi,
      'dbo.SeatStatusHistory',
      `CREATE TABLE dbo.SeatStatusHistory (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        ScreenId INT NOT NULL,
        SeatId BIGINT NOT NULL,
        SeatBlockId BIGINT NULL,
        OldStatus VARCHAR(20) NOT NULL,
        NewStatus VARCHAR(20) NOT NULL,
        Reason VARCHAR(20) NULL,
        Note NVARCHAR(300) NULL,
        ByUserId INT NULL,
        AtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_SeatStatusHistory_AtUtc DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_SeatStatusHistory PRIMARY KEY (Id),
        CONSTRAINT FK_SeatStatusHistory_Seat FOREIGN KEY (TenantId, ScreenId, SeatId) REFERENCES dbo.Seat (TenantId, ScreenId, Id),
        CONSTRAINT FK_SeatStatusHistory_SeatBlock FOREIGN KEY (TenantId, SeatId, SeatBlockId) REFERENCES dbo.SeatBlock (TenantId, SeatId, Id),
        CONSTRAINT CK_SeatStatusHistory_OldStatus CHECK (OldStatus IN ('AVAILABLE', 'BLOCKED')),
        CONSTRAINT CK_SeatStatusHistory_NewStatus CHECK (NewStatus IN ('AVAILABLE', 'BLOCKED')),
        CONSTRAINT CK_SeatStatusHistory_Reason CHECK (Reason IS NULL OR Reason IN ('BROKEN', 'HOUSE', 'VIP'))
      );`,
    );
    await createIndex(
      qi,
      'dbo.SeatStatusHistory',
      'IX_SeatStatusHistory_TenantId_SeatId_AtUtc',
      'CREATE INDEX IX_SeatStatusHistory_TenantId_SeatId_AtUtc ON dbo.SeatStatusHistory (TenantId, SeatId, AtUtc DESC);',
    );
    await createIndex(
      qi,
      'dbo.SeatStatusHistory',
      'IX_SeatStatusHistory_TenantId_SeatBlockId',
      'CREATE INDEX IX_SeatStatusHistory_TenantId_SeatBlockId ON dbo.SeatStatusHistory (TenantId, SeatBlockId) WHERE SeatBlockId IS NOT NULL;',
    );
    await addTenantRls(qi, 'dbo.SeatStatusHistory');

    // Online availability per screen + category + channel: release N minutes before the show,
    // or cap the share sold online. Exactly one of the two.
    await createTable(
      qi,
      'dbo.OnlineSeatRule',
      `CREATE TABLE dbo.OnlineSeatRule (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        ScreenId INT NOT NULL,
        SeatCategoryId INT NOT NULL,
        SalesChannelId INT NOT NULL,
        ReleaseMinutesBeforeShow SMALLINT NULL,
        MaxOnlinePercent TINYINT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_OnlineSeatRule_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_OnlineSeatRule_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        CONSTRAINT PK_OnlineSeatRule PRIMARY KEY (Id),
        CONSTRAINT UQ_OnlineSeatRule_TenantId_ScreenId_SeatCategoryId_SalesChannelId UNIQUE (TenantId, ScreenId, SeatCategoryId, SalesChannelId),
        CONSTRAINT FK_OnlineSeatRule_Screen FOREIGN KEY (TenantId, ScreenId) REFERENCES dbo.Screen (TenantId, Id),
        CONSTRAINT FK_OnlineSeatRule_SeatCategory FOREIGN KEY (TenantId, SeatCategoryId) REFERENCES dbo.SeatCategory (TenantId, Id),
        CONSTRAINT FK_OnlineSeatRule_SalesChannel FOREIGN KEY (TenantId, SalesChannelId) REFERENCES dbo.SalesChannel (TenantId, Id),
        CONSTRAINT CK_OnlineSeatRule_ExactlyOne CHECK (
          (ReleaseMinutesBeforeShow IS NOT NULL AND MaxOnlinePercent IS NULL)
          OR (ReleaseMinutesBeforeShow IS NULL AND MaxOnlinePercent IS NOT NULL)
        ),
        CONSTRAINT CK_OnlineSeatRule_ReleaseMinutesBeforeShow CHECK (ReleaseMinutesBeforeShow IS NULL OR ReleaseMinutesBeforeShow BETWEEN 1 AND 1440),
        CONSTRAINT CK_OnlineSeatRule_MaxOnlinePercent CHECK (MaxOnlinePercent IS NULL OR MaxOnlinePercent BETWEEN 0 AND 100)
      );`,
    );
    await createIndex(
      qi,
      'dbo.OnlineSeatRule',
      'IX_OnlineSeatRule_TenantId_SeatCategoryId',
      'CREATE INDEX IX_OnlineSeatRule_TenantId_SeatCategoryId ON dbo.OnlineSeatRule (TenantId, SeatCategoryId);',
    );
    await createIndex(
      qi,
      'dbo.OnlineSeatRule',
      'IX_OnlineSeatRule_TenantId_SalesChannelId',
      'CREATE INDEX IX_OnlineSeatRule_TenantId_SalesChannelId ON dbo.OnlineSeatRule (TenantId, SalesChannelId);',
    );
    await addTenantRls(qi, 'dbo.OnlineSeatRule');
  },

  async down(queryInterface) {
    await dropTablesIfEmpty(queryInterface, [
      'dbo.OnlineSeatRule',
      'dbo.SeatStatusHistory',
      'dbo.SeatBlock',
      'dbo.Seat',
      'dbo.ScreenLayout',
      'dbo.ScreenFormat',
      'dbo.Screen',
    ]);
  },
};
