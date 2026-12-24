'use strict';
// Shows (docs/database.md → Scheduling & pricing; D90–D94, D97, D105): Show, its prices and their history,
// its sales channels, one ShowSeat row per seat of an opened show, the online quotas fixed at opening,
// and SeatBlock.CarriedFromId for blocks copied to a new layout version.
// ShowSeat.HoldId and BookingId get their foreign keys with the booking tables (D105).
const {
  run,
  columnExists,
  createIndex,
  addConstraint,
  createTenantTable,
} = require('../src/migrationHelpers');

const SHOW = `CREATE TABLE dbo.Show (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CinemaId INT NOT NULL,
        ScreenId INT NOT NULL,
        MovieId INT NOT NULL,
        LanguageId INT NOT NULL,
        MovieFormatId INT NOT NULL,
        SoundFormatId INT NULL,
        CensorRatingId INT NOT NULL,
        ScreenLayoutId INT NULL,
        BusinessDate DATE NOT NULL,
        StartsAtUtc DATETIME2(3) NOT NULL,
        EndsAtUtc DATETIME2(3) NOT NULL,
        DurationMinutes SMALLINT NOT NULL,
        IntervalMinutes SMALLINT NOT NULL,
        EndCreditMinutes SMALLINT NULL,
        TrailerMinutes SMALLINT NOT NULL CONSTRAINT DF_Show_TrailerMinutes DEFAULT 0,
        CleaningMinutes SMALLINT NOT NULL,
        BookingOpensAtUtc DATETIME2(3) NULL,
        BookingClosesMinutesBefore SMALLINT NOT NULL CONSTRAINT DF_Show_BookingClosesMinutesBefore DEFAULT 10,
        Status VARCHAR(12) NOT NULL CONSTRAINT DF_Show_Status DEFAULT 'DRAFT',
        IsSpecialShow BIT NOT NULL CONSTRAINT DF_Show_IsSpecialShow DEFAULT 0,
        IsPaidPreview BIT NOT NULL CONSTRAINT DF_Show_IsPaidPreview DEFAULT 0,
        OpenedAtUtc DATETIME2(3) NULL,
        HouseSeatsReleasedAtUtc DATETIME2(3) NULL,
        CancelledAtUtc DATETIME2(3) NULL,
        Remarks NVARCHAR(300) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Show_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Show_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Show PRIMARY KEY (Id),
        CONSTRAINT UQ_Show_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT FK_Show_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_Show_Screen FOREIGN KEY (TenantId, CinemaId, ScreenId) REFERENCES dbo.Screen (TenantId, CinemaId, Id),
        CONSTRAINT FK_Show_ScreenLayout FOREIGN KEY (TenantId, ScreenId, ScreenLayoutId) REFERENCES dbo.ScreenLayout (TenantId, ScreenId, Id),
        CONSTRAINT FK_Show_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT FK_Show_Language FOREIGN KEY (LanguageId) REFERENCES dbo.Language (Id),
        CONSTRAINT FK_Show_MovieFormat FOREIGN KEY (MovieFormatId) REFERENCES dbo.MovieFormat (Id),
        CONSTRAINT FK_Show_SoundFormat FOREIGN KEY (SoundFormatId) REFERENCES dbo.SoundFormat (Id),
        CONSTRAINT FK_Show_CensorRating FOREIGN KEY (CensorRatingId) REFERENCES dbo.CensorRating (Id),
        CONSTRAINT CK_Show_Status CHECK (Status IN ('DRAFT', 'OPEN', 'CLOSED', 'CANCELLED')),
        CONSTRAINT CK_Show_Times CHECK (EndsAtUtc > StartsAtUtc),
        CONSTRAINT CK_Show_Minutes CHECK (DurationMinutes BETWEEN 1 AND 600 AND IntervalMinutes BETWEEN 0 AND 60
          AND (EndCreditMinutes IS NULL OR (EndCreditMinutes BETWEEN 0 AND 60 AND EndCreditMinutes < DurationMinutes))
          AND TrailerMinutes BETWEEN 0 AND 60 AND CleaningMinutes BETWEEN 0 AND 120),
        CONSTRAINT CK_Show_BookingWindow CHECK (BookingClosesMinutesBefore BETWEEN 0 AND 1440
          AND (BookingOpensAtUtc IS NULL OR BookingOpensAtUtc < StartsAtUtc)),
        CONSTRAINT CK_Show_Opened CHECK (Status IN ('DRAFT', 'CANCELLED') OR (ScreenLayoutId IS NOT NULL AND OpenedAtUtc IS NOT NULL)),
        CONSTRAINT CK_Show_DraftClean CHECK (Status <> 'DRAFT' OR (ScreenLayoutId IS NULL AND OpenedAtUtc IS NULL AND HouseSeatsReleasedAtUtc IS NULL)),
        CONSTRAINT CK_Show_Cancelled CHECK ((Status = 'CANCELLED' AND CancelledAtUtc IS NOT NULL) OR (Status <> 'CANCELLED' AND CancelledAtUtc IS NULL))
      );`;

const SHOW_PRICE = `CREATE TABLE dbo.ShowPrice (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        ShowId INT NOT NULL,
        SeatCategoryId INT NOT NULL,
        PricePaise BIGINT NULL,
        Price3dPaise BIGINT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ShowPrice_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ShowPrice_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_ShowPrice PRIMARY KEY (Id),
        CONSTRAINT UQ_ShowPrice_TenantId_ShowId_SeatCategoryId UNIQUE (TenantId, ShowId, SeatCategoryId),
        CONSTRAINT FK_ShowPrice_Show FOREIGN KEY (TenantId, ShowId) REFERENCES dbo.Show (TenantId, Id),
        CONSTRAINT FK_ShowPrice_SeatCategory FOREIGN KEY (TenantId, SeatCategoryId) REFERENCES dbo.SeatCategory (TenantId, Id),
        CONSTRAINT CK_ShowPrice_Price CHECK ((PricePaise IS NULL OR PricePaise >= 0) AND (Price3dPaise IS NULL OR Price3dPaise >= 0))
      );`;

const PRICE_HISTORY = `CREATE TABLE dbo.PriceHistory (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        ShowId INT NOT NULL,
        SeatCategoryId INT NOT NULL,
        OldPricePaise BIGINT NULL,
        NewPricePaise BIGINT NULL,
        OldPrice3dPaise BIGINT NULL,
        NewPrice3dPaise BIGINT NULL,
        Source VARCHAR(10) NOT NULL,
        ChangedByUserId INT NULL,
        ChangedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_PriceHistory_ChangedAtUtc DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_PriceHistory PRIMARY KEY (Id),
        CONSTRAINT FK_PriceHistory_Show FOREIGN KEY (TenantId, ShowId) REFERENCES dbo.Show (TenantId, Id),
        CONSTRAINT FK_PriceHistory_SeatCategory FOREIGN KEY (TenantId, SeatCategoryId) REFERENCES dbo.SeatCategory (TenantId, Id),
        CONSTRAINT CK_PriceHistory_Source CHECK (Source IN ('MANUAL', 'COPY'))
      );`;

const SHOW_SALES_CHANNEL = `CREATE TABLE dbo.ShowSalesChannel (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        ShowId INT NOT NULL,
        SalesChannelId INT NOT NULL,
        IsOpen BIT NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ShowSalesChannel_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ShowSalesChannel_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        CONSTRAINT PK_ShowSalesChannel PRIMARY KEY (Id),
        CONSTRAINT UQ_ShowSalesChannel_TenantId_ShowId_SalesChannelId UNIQUE (TenantId, ShowId, SalesChannelId),
        CONSTRAINT FK_ShowSalesChannel_Show FOREIGN KEY (TenantId, ShowId) REFERENCES dbo.Show (TenantId, Id),
        CONSTRAINT FK_ShowSalesChannel_SalesChannel FOREIGN KEY (TenantId, SalesChannelId) REFERENCES Master.SalesChannel (TenantId, SalesChannelId)
      );`;

const SHOW_SEAT = `CREATE TABLE dbo.ShowSeat (
        ShowId INT NOT NULL,
        SeatId BIGINT NOT NULL,
        TenantId INT NOT NULL,
        SeatCategoryId INT NOT NULL,
        Status VARCHAR(12) NOT NULL,
        HoldId BIGINT NULL,
        HoldExpiresAtUtc DATETIME2(3) NULL,
        BookingId BIGINT NULL,
        BlockedOnline BIT NOT NULL,
        BlockedPos BIT NOT NULL,
        SeatBlockId BIGINT NULL,
        BlockReason VARCHAR(20) NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ShowSeat_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ShowSeat PRIMARY KEY CLUSTERED (ShowId, SeatId),
        CONSTRAINT FK_ShowSeat_Show FOREIGN KEY (TenantId, ShowId) REFERENCES dbo.Show (TenantId, Id),
        CONSTRAINT FK_ShowSeat_Seat FOREIGN KEY (TenantId, SeatId) REFERENCES dbo.Seat (TenantId, Id),
        CONSTRAINT FK_ShowSeat_SeatCategory FOREIGN KEY (TenantId, SeatCategoryId) REFERENCES dbo.SeatCategory (TenantId, Id),
        CONSTRAINT FK_ShowSeat_SeatBlock FOREIGN KEY (TenantId, SeatId, SeatBlockId) REFERENCES dbo.SeatBlock (TenantId, SeatId, Id),
        CONSTRAINT CK_ShowSeat_Status CHECK (Status IN ('AVAILABLE', 'HELD', 'BOOKED')),
        CONSTRAINT CK_ShowSeat_Sale CHECK (
          (Status = 'HELD' AND HoldId IS NOT NULL AND HoldExpiresAtUtc IS NOT NULL AND BookingId IS NULL) OR
          (Status = 'BOOKED' AND BookingId IS NOT NULL AND HoldId IS NULL AND HoldExpiresAtUtc IS NULL) OR
          (Status = 'AVAILABLE' AND HoldId IS NULL AND HoldExpiresAtUtc IS NULL AND BookingId IS NULL)),
        CONSTRAINT CK_ShowSeat_Block CHECK (
          (SeatBlockId IS NULL AND BlockReason IS NULL) OR
          (SeatBlockId IS NOT NULL AND BlockReason IS NOT NULL AND BlockReason IN ('BROKEN', 'HOUSE', 'VIP')))
      );`;

const SHOW_ONLINE_QUOTA = `CREATE TABLE dbo.ShowOnlineQuota (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        ShowId INT NOT NULL,
        SalesChannelId INT NOT NULL,
        SeatCategoryId INT NOT NULL,
        OpensAtUtc DATETIME2(3) NULL,
        LimitSeats INT NULL,
        UsedSeats INT NOT NULL CONSTRAINT DF_ShowOnlineQuota_UsedSeats DEFAULT 0,
        CONSTRAINT PK_ShowOnlineQuota PRIMARY KEY (Id),
        CONSTRAINT UQ_ShowOnlineQuota_TenantId_ShowId_SalesChannelId_SeatCategoryId UNIQUE (TenantId, ShowId, SalesChannelId, SeatCategoryId),
        CONSTRAINT FK_ShowOnlineQuota_Show FOREIGN KEY (TenantId, ShowId) REFERENCES dbo.Show (TenantId, Id),
        CONSTRAINT FK_ShowOnlineQuota_SalesChannel FOREIGN KEY (TenantId, SalesChannelId) REFERENCES Master.SalesChannel (TenantId, SalesChannelId),
        CONSTRAINT FK_ShowOnlineQuota_SeatCategory FOREIGN KEY (TenantId, SeatCategoryId) REFERENCES dbo.SeatCategory (TenantId, Id),
        CONSTRAINT CK_ShowOnlineQuota_Rule CHECK (OpensAtUtc IS NOT NULL OR LimitSeats IS NOT NULL),
        CONSTRAINT CK_ShowOnlineQuota_Used CHECK (UsedSeats >= 0 AND (LimitSeats IS NULL OR UsedSeats <= LimitSeats))
      );`;

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTenantTable(qi, 'dbo.Show', SHOW);
    // The overlap rule and the day view of a screen.
    await createIndex(
      qi,
      'dbo.Show',
      'IX_Show_TenantId_ScreenId_StartsAtUtc',
      'CREATE INDEX IX_Show_TenantId_ScreenId_StartsAtUtc ON dbo.Show (TenantId, ScreenId, StartsAtUtc) INCLUDE (EndsAtUtc, CleaningMinutes, Status);',
    );
    // "A future show uses this film" / "a show uses this layout version".
    await createIndex(
      qi,
      'dbo.Show',
      'IX_Show_TenantId_MovieId_StartsAtUtc',
      'CREATE INDEX IX_Show_TenantId_MovieId_StartsAtUtc ON dbo.Show (TenantId, MovieId, StartsAtUtc);',
    );
    await createIndex(
      qi,
      'dbo.Show',
      'IX_Show_TenantId_ScreenLayoutId',
      'CREATE INDEX IX_Show_TenantId_ScreenLayoutId ON dbo.Show (TenantId, ScreenLayoutId);',
    );

    await createTenantTable(qi, 'dbo.ShowPrice', SHOW_PRICE);

    await createTenantTable(qi, 'dbo.PriceHistory', PRICE_HISTORY);
    await createIndex(
      qi,
      'dbo.PriceHistory',
      'IX_PriceHistory_TenantId_ShowId_SeatCategoryId_ChangedAtUtc',
      'CREATE INDEX IX_PriceHistory_TenantId_ShowId_SeatCategoryId_ChangedAtUtc ON dbo.PriceHistory (TenantId, ShowId, SeatCategoryId, ChangedAtUtc);',
    );
    // Append-only for every login, like AuditLog and SeatStatusHistory (D51).
    await run(
      qi,
      `CREATE OR ALTER TRIGGER dbo.TR_PriceHistory_AppendOnly ON dbo.PriceHistory INSTEAD OF UPDATE, DELETE AS
BEGIN
  SET NOCOUNT ON;
  THROW 50010, N'PriceHistory is append-only.', 1;
END;`,
    );

    await createTenantTable(qi, 'dbo.ShowSalesChannel', SHOW_SALES_CHANNEL);

    await createTenantTable(qi, 'dbo.ShowSeat', SHOW_SEAT);
    // Blocking 100 seats over 70 shows is 7,000 row locks: never swap them for a lock on the whole table (D97).
    await run(qi, 'ALTER TABLE dbo.ShowSeat SET (LOCK_ESCALATION = DISABLE);');
    await createIndex(
      qi,
      'dbo.ShowSeat',
      'IX_ShowSeat_SeatBlock',
      'CREATE INDEX IX_ShowSeat_SeatBlock ON dbo.ShowSeat (TenantId, SeatBlockId) WHERE SeatBlockId IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.ShowSeat',
      'IX_ShowSeat_Seat',
      'CREATE INDEX IX_ShowSeat_Seat ON dbo.ShowSeat (TenantId, SeatId);',
    );

    await createTenantTable(qi, 'dbo.ShowOnlineQuota', SHOW_ONLINE_QUOTA);

    // A block copied to a new layout version names the first original (D92, D97).
    if (!(await columnExists(qi, 'dbo.SeatBlock', 'CarriedFromId')))
      await run(qi, 'ALTER TABLE dbo.SeatBlock ADD CarriedFromId BIGINT NULL;');
    await addConstraint(
      qi,
      'FK_SeatBlock_CarriedFrom',
      'ALTER TABLE dbo.SeatBlock ADD CONSTRAINT FK_SeatBlock_CarriedFrom FOREIGN KEY (TenantId, CarriedFromId) REFERENCES dbo.SeatBlock (TenantId, Id);',
    );
    await createIndex(
      qi,
      'dbo.SeatBlock',
      'UQ_SeatBlock_TenantId_CarriedFromId_SeatId',
      'CREATE UNIQUE INDEX UQ_SeatBlock_TenantId_CarriedFromId_SeatId ON dbo.SeatBlock (TenantId, CarriedFromId, SeatId) WHERE CarriedFromId IS NOT NULL;',
    );
  },

  async down() {
    throw new Error(
      '202612301000-shows: down() refuses to drop the show tables (schedules, prices and their history) and SeatBlock.CarriedFromId',
    );
  },
};
