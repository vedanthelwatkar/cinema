'use strict';
// Scope v2 seat rules (G6, G7, G8; D83, docs/backoffice.md → Cinema seat rules):
// - SeatChannelRule: block a cinema's seats on one side of the counter. BlockFor ONLINE = not
//   sold on the web app or partner channels; POS = not sold at the box office / POS. The scope
//   narrows by the optional columns: cinema-wide (all NULL), one screen, one seat category (on
//   every screen or one), or one seat (screen + seat label; labels survive layout versions).
//   The unique key treats NULL as a value, so the same scope + side can't be listed twice.
// - HouseSeatReleaseRule: house seats (SeatBlock Reason HOUSE) go back on sale N minutes before
//   the show, on the days in DaysOfWeek (bit 0 = Monday … bit 6 = Sunday) and between the
//   optional FromDate/ToDate (cinema-local). The release job comes with ShowSeat (booking engine).
// - Cinema.ShowBrokenSeatsOnline: customers see broken seats (SeatBlock Reason BROKEN) as
//   broken instead of plain unavailable. Default off.
// Both tables are tenant tables joined to sec.TenantPolicy in the same transaction. Adds tables
// and a defaulted column: down() refuses.
const {
  createTenantTable,
  createIndex,
  columnExists,
  addConstraint,
  run,
} = require('../src/migrationHelpers');

const SEAT_CHANNEL_RULE = `CREATE TABLE dbo.SeatChannelRule (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CinemaId INT NOT NULL,
        ScreenId INT NULL,
        SeatCategoryId INT NULL,
        SeatLabel VARCHAR(10) NULL,
        BlockFor VARCHAR(20) NOT NULL,
        Note NVARCHAR(300) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_SeatChannelRule_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_SeatChannelRule_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        CONSTRAINT PK_SeatChannelRule PRIMARY KEY (Id),
        CONSTRAINT UQ_SeatChannelRule_TenantId_CinemaId_Scope UNIQUE (TenantId, CinemaId, ScreenId, SeatCategoryId, SeatLabel, BlockFor),
        CONSTRAINT FK_SeatChannelRule_Cinema FOREIGN KEY (TenantId, CinemaId) REFERENCES dbo.Cinema (TenantId, Id),
        CONSTRAINT FK_SeatChannelRule_Screen FOREIGN KEY (TenantId, CinemaId, ScreenId) REFERENCES dbo.Screen (TenantId, CinemaId, Id),
        CONSTRAINT FK_SeatChannelRule_SeatCategory FOREIGN KEY (TenantId, SeatCategoryId) REFERENCES dbo.SeatCategory (TenantId, Id),
        CONSTRAINT CK_SeatChannelRule_BlockFor CHECK (BlockFor IN ('ONLINE', 'POS')),
        CONSTRAINT CK_SeatChannelRule_SeatLabel CHECK (
          SeatLabel IS NULL
          OR (ScreenId IS NOT NULL AND SeatCategoryId IS NULL AND LEN(SeatLabel) >= 1
              AND SeatLabel NOT LIKE '%[^A-Z0-9-]%' COLLATE Latin1_General_BIN2)
        )
      );`;

const HOUSE_SEAT_RELEASE_RULE = `CREATE TABLE dbo.HouseSeatReleaseRule (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CinemaId INT NOT NULL,
        ScreenId INT NULL,
        ReleaseMinutesBeforeShow SMALLINT NOT NULL,
        DaysOfWeek TINYINT NOT NULL,
        FromDate DATE NULL,
        ToDate DATE NULL,
        Note NVARCHAR(300) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_HouseSeatReleaseRule_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_HouseSeatReleaseRule_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        CONSTRAINT PK_HouseSeatReleaseRule PRIMARY KEY (Id),
        CONSTRAINT FK_HouseSeatReleaseRule_Cinema FOREIGN KEY (TenantId, CinemaId) REFERENCES dbo.Cinema (TenantId, Id),
        CONSTRAINT FK_HouseSeatReleaseRule_Screen FOREIGN KEY (TenantId, CinemaId, ScreenId) REFERENCES dbo.Screen (TenantId, CinemaId, Id),
        CONSTRAINT CK_HouseSeatReleaseRule_Minutes CHECK (ReleaseMinutesBeforeShow BETWEEN 1 AND 1440),
        CONSTRAINT CK_HouseSeatReleaseRule_DaysOfWeek CHECK (DaysOfWeek BETWEEN 1 AND 127),
        CONSTRAINT CK_HouseSeatReleaseRule_Dates CHECK (FromDate IS NULL OR ToDate IS NULL OR ToDate >= FromDate)
      );`;

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    if (!(await columnExists(qi, 'dbo.Cinema', 'ShowBrokenSeatsOnline')))
      await run(
        qi,
        'ALTER TABLE dbo.Cinema ADD ShowBrokenSeatsOnline BIT NOT NULL CONSTRAINT DF_Cinema_ShowBrokenSeatsOnline DEFAULT 0;',
      );

    // A rule's screen must be a screen of the rule's cinema, checked by the database: both
    // tables reference Screen on (TenantId, CinemaId, Id) like Seat → ScreenLayout.
    await addConstraint(
      qi,
      'UQ_Screen_TenantId_CinemaId_Id',
      'ALTER TABLE dbo.Screen ADD CONSTRAINT UQ_Screen_TenantId_CinemaId_Id UNIQUE (TenantId, CinemaId, Id);',
    );

    await createTenantTable(qi, 'dbo.SeatChannelRule', SEAT_CHANNEL_RULE);
    // FK lookups (screen / category in use) start with TenantId; the unique key serves by-cinema reads.
    await createIndex(
      qi,
      'dbo.SeatChannelRule',
      'IX_SeatChannelRule_TenantId_ScreenId',
      'CREATE INDEX IX_SeatChannelRule_TenantId_ScreenId ON dbo.SeatChannelRule (TenantId, ScreenId) WHERE ScreenId IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.SeatChannelRule',
      'IX_SeatChannelRule_TenantId_SeatCategoryId',
      'CREATE INDEX IX_SeatChannelRule_TenantId_SeatCategoryId ON dbo.SeatChannelRule (TenantId, SeatCategoryId) WHERE SeatCategoryId IS NOT NULL;',
    );

    await createTenantTable(qi, 'dbo.HouseSeatReleaseRule', HOUSE_SEAT_RELEASE_RULE);
    await createIndex(
      qi,
      'dbo.HouseSeatReleaseRule',
      'IX_HouseSeatReleaseRule_TenantId_CinemaId',
      'CREATE INDEX IX_HouseSeatReleaseRule_TenantId_CinemaId ON dbo.HouseSeatReleaseRule (TenantId, CinemaId);',
    );
    await createIndex(
      qi,
      'dbo.HouseSeatReleaseRule',
      'IX_HouseSeatReleaseRule_TenantId_ScreenId',
      'CREATE INDEX IX_HouseSeatReleaseRule_TenantId_ScreenId ON dbo.HouseSeatReleaseRule (TenantId, ScreenId) WHERE ScreenId IS NOT NULL;',
    );
  },

  async down() {
    throw new Error(
      '202612221100-seat-channel-house-rules: down() refuses to drop SeatChannelRule, HouseSeatReleaseRule (staff-entered rules, any row count), Cinema.ShowBrokenSeatsOnline and UQ_Screen_TenantId_CinemaId_Id',
    );
  },
};
