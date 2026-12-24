'use strict';
// Holds and bookings (docs/booking-engine.md, docs/database.md → Booking & payments; D113–D118): the guest
// buyer, the partner and its cinemas, SeatHold with its seats and quota places, Booking with its seats, and
// the foreign keys of ShowSeat.HoldId and BookingId. The payment tables follow with the payment code.
// SeatId has no foreign key to Seat on the hold and booking seats: the label is copied, and a key would stop a
// layout version from being edited again after one expired hold.
const {
  createIndex,
  addCheckedConstraint,
  replaceCheck,
  createTenantTable,
} = require('../src/migrationHelpers');

const GUEST_SESSION = `CREATE TABLE dbo.GuestSession (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        PublicId UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_GuestSession_PublicId DEFAULT NEWID(),
        IpHash VARCHAR(64) NOT NULL,
        ExpiresAtUtc DATETIME2(3) NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_GuestSession_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_GuestSession PRIMARY KEY (Id),
        CONSTRAINT UQ_GuestSession_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_GuestSession_TenantId_PublicId UNIQUE (TenantId, PublicId),
        CONSTRAINT FK_GuestSession_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id)
      );`;

const PARTNER = `CREATE TABLE dbo.Partner (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(150) NOT NULL,
        PartnerType VARCHAR(10) NOT NULL,
        SalesChannelId INT NOT NULL,
        AllCinemas BIT NOT NULL CONSTRAINT DF_Partner_AllCinemas DEFAULT 0,
        IsActive BIT NOT NULL CONSTRAINT DF_Partner_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Partner_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Partner_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Partner PRIMARY KEY (Id),
        CONSTRAINT UQ_Partner_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Partner_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_Partner_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_Partner_SalesChannel FOREIGN KEY (TenantId, SalesChannelId) REFERENCES Master.SalesChannel (TenantId, SalesChannelId),
        CONSTRAINT CK_Partner_PartnerType CHECK (PartnerType IN ('BMS', 'DISTRICT', 'POS', 'OTHER'))
      );`;

const PARTNER_CINEMA = `CREATE TABLE dbo.PartnerCinema (
        TenantId INT NOT NULL,
        PartnerId INT NOT NULL,
        CinemaId INT NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_PartnerCinema_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_PartnerCinema PRIMARY KEY (TenantId, PartnerId, CinemaId),
        CONSTRAINT FK_PartnerCinema_Partner FOREIGN KEY (TenantId, PartnerId) REFERENCES dbo.Partner (TenantId, Id),
        CONSTRAINT FK_PartnerCinema_Cinema FOREIGN KEY (TenantId, CinemaId) REFERENCES dbo.Cinema (TenantId, Id)
      );`;

const SEAT_HOLD = `CREATE TABLE dbo.SeatHold (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        PublicId UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_SeatHold_PublicId DEFAULT NEWID(),
        ShowId INT NOT NULL,
        SalesChannelId INT NOT NULL,
        Side VARCHAR(6) NOT NULL,
        PartnerId INT NULL,
        GuestSessionId INT NULL,
        Status VARCHAR(10) NOT NULL CONSTRAINT DF_SeatHold_Status DEFAULT 'ACTIVE',
        ExpiresAtUtc DATETIME2(3) NOT NULL,
        PaymentStartedAtUtc DATETIME2(3) NULL,
        SeatCount SMALLINT NOT NULL,
        TotalPaise BIGINT NOT NULL,
        CustomerName NVARCHAR(150) NULL,
        CustomerMobile VARCHAR(20) NULL,
        CustomerEmail NVARCHAR(254) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_SeatHold_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        EndedAtUtc DATETIME2(3) NULL,
        CONSTRAINT PK_SeatHold PRIMARY KEY (Id),
        CONSTRAINT UQ_SeatHold_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_SeatHold_TenantId_ShowId_Id UNIQUE (TenantId, ShowId, Id),
        CONSTRAINT UQ_SeatHold_TenantId_PublicId UNIQUE (TenantId, PublicId),
        CONSTRAINT FK_SeatHold_Show FOREIGN KEY (TenantId, ShowId) REFERENCES dbo.Show (TenantId, Id),
        CONSTRAINT FK_SeatHold_SalesChannel FOREIGN KEY (TenantId, SalesChannelId) REFERENCES Master.SalesChannel (TenantId, SalesChannelId),
        CONSTRAINT FK_SeatHold_Partner FOREIGN KEY (TenantId, PartnerId) REFERENCES dbo.Partner (TenantId, Id),
        CONSTRAINT FK_SeatHold_GuestSession FOREIGN KEY (TenantId, GuestSessionId) REFERENCES dbo.GuestSession (TenantId, Id),
        CONSTRAINT CK_SeatHold_Side CHECK (Side IN ('ONLINE', 'POS')),
        CONSTRAINT CK_SeatHold_Status CHECK (Status IN ('ACTIVE', 'CONVERTED', 'RELEASED', 'EXPIRED')),
        CONSTRAINT CK_SeatHold_Owner CHECK ((PartnerId IS NOT NULL AND GuestSessionId IS NULL)
          OR (PartnerId IS NULL AND GuestSessionId IS NOT NULL AND Side = 'ONLINE')),
        CONSTRAINT CK_SeatHold_Ended CHECK ((Status = 'ACTIVE' AND EndedAtUtc IS NULL) OR (Status <> 'ACTIVE' AND EndedAtUtc IS NOT NULL)),
        CONSTRAINT CK_SeatHold_Totals CHECK (SeatCount > 0 AND TotalPaise > 0)
      );`;

// The price and tax of one seat (docs/tax-engine.md → Snapshot): the same columns on the hold and the booking.
const SEAT_HOLD_SEAT = `CREATE TABLE dbo.SeatHoldSeat (
        HoldId BIGINT NOT NULL,
        SeatId BIGINT NOT NULL,
        TenantId INT NOT NULL,
        SeatLabel VARCHAR(10) NOT NULL,
        SeatCategoryId INT NOT NULL,
        PricePaise BIGINT NOT NULL,
        CgstPaise BIGINT NOT NULL,
        SgstPaise BIGINT NOT NULL,
        ServiceChargePaise BIGINT NOT NULL,
        TmcPaise BIGINT NOT NULL,
        CessPaise BIGINT NOT NULL,
        LbetPaise BIGINT NOT NULL,
        NetPaise BIGINT NOT NULL,
        RoundingPaise SMALLINT NOT NULL,
        TaxableBasePaise BIGINT NOT NULL,
        RebatePaise BIGINT NOT NULL,
        PayablePaise BIGINT NOT NULL,
        GstStateCode CHAR(2) NOT NULL,
        LanguageCode VARCHAR(10) NOT NULL,
        RebateApplicable BIT NOT NULL,
        TaxProvider VARCHAR(20) NOT NULL,
        TaxedAtUtc DATETIME2(3) NOT NULL,
        CONSTRAINT PK_SeatHoldSeat PRIMARY KEY CLUSTERED (HoldId, SeatId),
        CONSTRAINT FK_SeatHoldSeat_SeatHold FOREIGN KEY (TenantId, HoldId) REFERENCES dbo.SeatHold (TenantId, Id),
        CONSTRAINT FK_SeatHoldSeat_SeatCategory FOREIGN KEY (TenantId, SeatCategoryId) REFERENCES dbo.SeatCategory (TenantId, Id),
        CONSTRAINT CK_SeatHoldSeat_Parts CHECK (CgstPaise >= 0 AND SgstPaise >= 0 AND ServiceChargePaise >= 0 AND TmcPaise >= 0
          AND CessPaise >= 0 AND LbetPaise >= 0 AND NetPaise >= 0 AND TaxableBasePaise BETWEEN 0 AND PricePaise
          AND CgstPaise + SgstPaise + ServiceChargePaise + TmcPaise + CessPaise + LbetPaise + NetPaise = PricePaise),
        CONSTRAINT CK_SeatHoldSeat_Payable CHECK (RebatePaise >= 0 AND PayablePaise >= 0 AND PayablePaise = PricePaise - RebatePaise)
      );`;

const SEAT_HOLD_QUOTA = `CREATE TABLE dbo.SeatHoldQuota (
        HoldId BIGINT NOT NULL,
        SeatCategoryId INT NOT NULL,
        TenantId INT NOT NULL,
        SalesChannelId INT NOT NULL,
        Seats SMALLINT NOT NULL,
        CONSTRAINT PK_SeatHoldQuota PRIMARY KEY CLUSTERED (HoldId, SeatCategoryId),
        CONSTRAINT FK_SeatHoldQuota_SeatHold FOREIGN KEY (TenantId, HoldId) REFERENCES dbo.SeatHold (TenantId, Id),
        CONSTRAINT FK_SeatHoldQuota_SeatCategory FOREIGN KEY (TenantId, SeatCategoryId) REFERENCES dbo.SeatCategory (TenantId, Id),
        CONSTRAINT FK_SeatHoldQuota_SalesChannel FOREIGN KEY (TenantId, SalesChannelId) REFERENCES Master.SalesChannel (TenantId, SalesChannelId),
        CONSTRAINT CK_SeatHoldQuota_Seats CHECK (Seats > 0)
      );`;

const BOOKING = `CREATE TABLE dbo.Booking (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        PublicId UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_Booking_PublicId DEFAULT NEWID(),
        BookingCode VARCHAR(10) NOT NULL,
        ShowId INT NOT NULL,
        HoldId BIGINT NOT NULL,
        SalesChannelId INT NOT NULL,
        Side VARCHAR(6) NOT NULL,
        PartnerId INT NULL,
        GuestSessionId INT NULL,
        PartnerRef VARCHAR(64) COLLATE Latin1_General_100_BIN2 NULL,
        CustomerName NVARCHAR(150) NULL,
        CustomerMobile VARCHAR(20) NULL,
        CustomerEmail NVARCHAR(254) NULL,
        Status VARCHAR(10) NOT NULL CONSTRAINT DF_Booking_Status DEFAULT 'CONFIRMED',
        SeatCount SMALLINT NOT NULL,
        TotalPaise BIGINT NOT NULL,
        ConfirmedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Booking_ConfirmedAtUtc DEFAULT SYSUTCDATETIME(),
        CheckedInAtUtc DATETIME2(3) NULL,
        CancelledAtUtc DATETIME2(3) NULL,
        CancelReason NVARCHAR(300) NULL,
        CancelledBy VARCHAR(40) NULL,
        CONSTRAINT PK_Booking PRIMARY KEY (Id),
        CONSTRAINT UQ_Booking_TenantId_ShowId_Id UNIQUE (TenantId, ShowId, Id),
        CONSTRAINT UQ_Booking_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Booking_TenantId_PublicId UNIQUE (TenantId, PublicId),
        CONSTRAINT UQ_Booking_TenantId_BookingCode UNIQUE (TenantId, BookingCode),
        CONSTRAINT UQ_Booking_TenantId_HoldId UNIQUE (TenantId, HoldId),
        CONSTRAINT FK_Booking_SeatHold FOREIGN KEY (TenantId, ShowId, HoldId) REFERENCES dbo.SeatHold (TenantId, ShowId, Id),
        CONSTRAINT FK_Booking_SalesChannel FOREIGN KEY (TenantId, SalesChannelId) REFERENCES Master.SalesChannel (TenantId, SalesChannelId),
        CONSTRAINT FK_Booking_Partner FOREIGN KEY (TenantId, PartnerId) REFERENCES dbo.Partner (TenantId, Id),
        CONSTRAINT FK_Booking_GuestSession FOREIGN KEY (TenantId, GuestSessionId) REFERENCES dbo.GuestSession (TenantId, Id),
        CONSTRAINT CK_Booking_BookingCode CHECK (LEN(BookingCode) = 10 AND BookingCode COLLATE Latin1_General_100_BIN2 NOT LIKE '%[^0-9A-HJKMNP-TV-Z]%'),
        CONSTRAINT CK_Booking_Side CHECK (Side IN ('ONLINE', 'POS')),
        CONSTRAINT CK_Booking_Status CHECK (Status IN ('CONFIRMED', 'CANCELLED')),
        CONSTRAINT CK_Booking_Owner CHECK ((PartnerId IS NOT NULL AND GuestSessionId IS NULL)
          OR (PartnerId IS NULL AND GuestSessionId IS NOT NULL AND Side = 'ONLINE' AND PartnerRef IS NULL)),
        CONSTRAINT CK_Booking_Cancelled CHECK ((Status = 'CONFIRMED' AND CancelledAtUtc IS NULL AND CancelReason IS NULL AND CancelledBy IS NULL)
          OR (Status = 'CANCELLED' AND CancelledAtUtc IS NOT NULL)),
        CONSTRAINT CK_Booking_Totals CHECK (SeatCount > 0 AND TotalPaise > 0)
      );`;

const BOOKING_SEAT = `CREATE TABLE dbo.BookingSeat (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        BookingId BIGINT NOT NULL,
        ShowId INT NOT NULL,
        SeatId BIGINT NOT NULL,
        SeatLabel VARCHAR(10) NOT NULL,
        SeatCategoryId INT NOT NULL,
        PricePaise BIGINT NOT NULL,
        CgstPaise BIGINT NOT NULL,
        SgstPaise BIGINT NOT NULL,
        ServiceChargePaise BIGINT NOT NULL,
        TmcPaise BIGINT NOT NULL,
        CessPaise BIGINT NOT NULL,
        LbetPaise BIGINT NOT NULL,
        NetPaise BIGINT NOT NULL,
        RoundingPaise SMALLINT NOT NULL,
        TaxableBasePaise BIGINT NOT NULL,
        RebatePaise BIGINT NOT NULL,
        PayablePaise BIGINT NOT NULL,
        GstStateCode CHAR(2) NOT NULL,
        LanguageCode VARCHAR(10) NOT NULL,
        RebateApplicable BIT NOT NULL,
        TaxProvider VARCHAR(20) NOT NULL,
        TaxedAtUtc DATETIME2(3) NOT NULL,
        Status VARCHAR(10) NOT NULL CONSTRAINT DF_BookingSeat_Status DEFAULT 'CONFIRMED',
        CONSTRAINT PK_BookingSeat PRIMARY KEY (Id),
        CONSTRAINT UQ_BookingSeat_TenantId_BookingId_SeatId UNIQUE (TenantId, BookingId, SeatId),
        CONSTRAINT FK_BookingSeat_Booking FOREIGN KEY (TenantId, ShowId, BookingId) REFERENCES dbo.Booking (TenantId, ShowId, Id),
        CONSTRAINT FK_BookingSeat_SeatCategory FOREIGN KEY (TenantId, SeatCategoryId) REFERENCES dbo.SeatCategory (TenantId, Id),
        CONSTRAINT CK_BookingSeat_Status CHECK (Status IN ('CONFIRMED', 'CANCELLED')),
        CONSTRAINT CK_BookingSeat_Parts CHECK (CgstPaise >= 0 AND SgstPaise >= 0 AND ServiceChargePaise >= 0 AND TmcPaise >= 0
          AND CessPaise >= 0 AND LbetPaise >= 0 AND NetPaise >= 0 AND TaxableBasePaise BETWEEN 0 AND PricePaise
          AND CgstPaise + SgstPaise + ServiceChargePaise + TmcPaise + CessPaise + LbetPaise + NetPaise = PricePaise),
        CONSTRAINT CK_BookingSeat_Payable CHECK (RebatePaise >= 0 AND PayablePaise >= 0 AND PayablePaise = PricePaise - RebatePaise)
      );`;

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTenantTable(qi, 'dbo.GuestSession', GUEST_SESSION);
    // The clean-up job, across companies.
    await createIndex(
      qi,
      'dbo.GuestSession',
      'IX_GuestSession_ExpiresAtUtc',
      'CREATE INDEX IX_GuestSession_ExpiresAtUtc ON dbo.GuestSession (ExpiresAtUtc);',
    );
    await createTenantTable(qi, 'dbo.Partner', PARTNER);
    await createTenantTable(qi, 'dbo.PartnerCinema', PARTNER_CINEMA);

    await createTenantTable(qi, 'dbo.SeatHold', SEAT_HOLD);
    // The expiry sweeper, across companies.
    await createIndex(
      qi,
      'dbo.SeatHold',
      'IX_SeatHold_ExpiresAtUtc_Active',
      "CREATE INDEX IX_SeatHold_ExpiresAtUtc_Active ON dbo.SeatHold (ExpiresAtUtc) INCLUDE (TenantId, ShowId) WHERE Status = 'ACTIVE';",
    );
    // The holds of one show: cancelling it, taking it off sale, seats held per address.
    await createIndex(
      qi,
      'dbo.SeatHold',
      'IX_SeatHold_TenantId_ShowId_Active',
      "CREATE INDEX IX_SeatHold_TenantId_ShowId_Active ON dbo.SeatHold (TenantId, ShowId) INCLUDE (ExpiresAtUtc, GuestSessionId, SeatCount) WHERE Status = 'ACTIVE';",
    );
    // One active hold per guest and show (D115).
    await createIndex(
      qi,
      'dbo.SeatHold',
      'UQ_SeatHold_TenantId_ShowId_GuestSessionId_Active',
      "CREATE UNIQUE INDEX UQ_SeatHold_TenantId_ShowId_GuestSessionId_Active ON dbo.SeatHold (TenantId, ShowId, GuestSessionId) WHERE Status = 'ACTIVE' AND GuestSessionId IS NOT NULL;",
    );
    // All holds of a guest: the seats held at once, and whether an old session may be deleted.
    await createIndex(
      qi,
      'dbo.SeatHold',
      'IX_SeatHold_TenantId_GuestSessionId',
      'CREATE INDEX IX_SeatHold_TenantId_GuestSessionId ON dbo.SeatHold (TenantId, GuestSessionId, Status) INCLUDE (ExpiresAtUtc, SeatCount) WHERE GuestSessionId IS NOT NULL;',
    );
    await createTenantTable(qi, 'dbo.SeatHoldSeat', SEAT_HOLD_SEAT);
    await createTenantTable(qi, 'dbo.SeatHoldQuota', SEAT_HOLD_QUOTA);

    await createTenantTable(qi, 'dbo.Booking', BOOKING);
    // "Does this show have bookings?"
    await createIndex(
      qi,
      'dbo.Booking',
      'IX_Booking_TenantId_ShowId_Status',
      'CREATE INDEX IX_Booking_TenantId_ShowId_Status ON dbo.Booking (TenantId, ShowId, Status);',
    );
    // A partner's reference is used once, whichever of its keys sends it.
    await createIndex(
      qi,
      'dbo.Booking',
      'UQ_Booking_TenantId_PartnerId_PartnerRef',
      'CREATE UNIQUE INDEX UQ_Booking_TenantId_PartnerId_PartnerRef ON dbo.Booking (TenantId, PartnerId, PartnerRef) WHERE PartnerRef IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.Booking',
      'IX_Booking_TenantId_GuestSessionId',
      'CREATE INDEX IX_Booking_TenantId_GuestSessionId ON dbo.Booking (TenantId, GuestSessionId) WHERE GuestSessionId IS NOT NULL;',
    );
    await createTenantTable(qi, 'dbo.BookingSeat', BOOKING_SEAT);
    // The last safety net against selling a seat twice. Never drop or relax it.
    await createIndex(
      qi,
      'dbo.BookingSeat',
      'UQ_BookingSeat_Show_Seat',
      "CREATE UNIQUE INDEX UQ_BookingSeat_Show_Seat ON dbo.BookingSeat (ShowId, SeatId) WHERE Status = 'CONFIRMED';",
    );

    // A seat points at a hold or booking of its own show only. No hold or booking existed before this
    // migration, so a row that already names one is a mistake and stops it with a clear message.
    await addCheckedConstraint(qi, {
      table: 'dbo.ShowSeat',
      name: 'FK_ShowSeat_SeatHold',
      badWhere:
        'HoldId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.SeatHold h WHERE h.TenantId = ShowSeat.TenantId AND h.ShowId = ShowSeat.ShowId AND h.Id = ShowSeat.HoldId)',
      sql: 'ALTER TABLE dbo.ShowSeat ADD CONSTRAINT FK_ShowSeat_SeatHold FOREIGN KEY (TenantId, ShowId, HoldId) REFERENCES dbo.SeatHold (TenantId, ShowId, Id);',
    });
    await addCheckedConstraint(qi, {
      table: 'dbo.ShowSeat',
      name: 'FK_ShowSeat_Booking',
      badWhere:
        'BookingId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.Booking b WHERE b.TenantId = ShowSeat.TenantId AND b.ShowId = ShowSeat.ShowId AND b.Id = ShowSeat.BookingId)',
      sql: 'ALTER TABLE dbo.ShowSeat ADD CONSTRAINT FK_ShowSeat_Booking FOREIGN KEY (TenantId, ShowId, BookingId) REFERENCES dbo.Booking (TenantId, ShowId, Id);',
    });

    // Guests send idempotency keys too (D113).
    await replaceCheck(qi, {
      table: 'dbo.IdempotencyKey',
      name: 'CK_IdempotencyKey_PrincipalKey',
      check:
        "(PrincipalKey LIKE 'staff:%' OR PrincipalKey LIKE 'customer:%' OR PrincipalKey LIKE 'partner:%' OR PrincipalKey LIKE 'guest:%')",
      badWhere:
        "NOT (PrincipalKey LIKE 'staff:%' OR PrincipalKey LIKE 'customer:%' OR PrincipalKey LIKE 'partner:%' OR PrincipalKey LIKE 'guest:%')",
    });
  },

  async down() {
    throw new Error('202612301040-booking-tables: down() refuses to drop holds, bookings and partners');
  },
};
