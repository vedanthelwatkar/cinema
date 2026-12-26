'use strict';
// Vouchers (docs/backoffice.md → Vouchers, docs/booking-engine.md → Vouchers, D142): the rules, their codes, what they
// are limited to, and the discount on a hold and its booking. There is no table of uses: a hold names its code, and the
// use counts while the hold is active and once it became a booking, also when that is cancelled later. So a hold that
// ends without a ticket gives the use back by itself.
const {
  addCheckedConstraint,
  columnExists,
  createIndex,
  createTenantTable,
  run,
} = require('../src/migrationHelpers');

const VOUCHER = `CREATE TABLE dbo.Voucher (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Name NVARCHAR(150) NOT NULL,
        CodeType VARCHAR(10) NOT NULL,
        DiscountType VARCHAR(10) NOT NULL,
        ValuePaise BIGINT NULL,
        PercentBps INT NULL,
        MaxDiscountPaise BIGINT NULL,
        MinOrderPaise BIGINT NULL,
        ValidFromUtc DATETIME2(3) NOT NULL,
        ValidToUtc DATETIME2(3) NOT NULL,
        UsesPerCode INT NULL,
        PerCustomerLimit INT NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Voucher_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Voucher_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Voucher_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Voucher PRIMARY KEY (Id),
        CONSTRAINT UQ_Voucher_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_Voucher_TenantId_Name UNIQUE (TenantId, Name),
        CONSTRAINT FK_Voucher_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT CK_Voucher_CodeType CHECK (CodeType IN ('SHARED', 'GENERATED')),
        CONSTRAINT CK_Voucher_DiscountType CHECK (DiscountType IN ('FLAT', 'PERCENT')),
        CONSTRAINT CK_Voucher_Value CHECK (
          (DiscountType = 'FLAT' AND ValuePaise IS NOT NULL AND ValuePaise > 0 AND PercentBps IS NULL AND MaxDiscountPaise IS NULL)
          OR (DiscountType = 'PERCENT' AND PercentBps IS NOT NULL AND PercentBps BETWEEN 1 AND 10000 AND ValuePaise IS NULL
              AND (MaxDiscountPaise IS NULL OR MaxDiscountPaise > 0))),
        CONSTRAINT CK_Voucher_Limits CHECK ((MinOrderPaise IS NULL OR MinOrderPaise > 0) AND (UsesPerCode IS NULL OR UsesPerCode > 0)
          AND (PerCustomerLimit IS NULL OR PerCustomerLimit > 0)
          AND (CodeType = 'SHARED' OR (UsesPerCode IS NOT NULL AND UsesPerCode = 1))),
        CONSTRAINT CK_Voucher_Valid CHECK (ValidFromUtc < ValidToUtc)
      );`;

const VOUCHER_CODE = `CREATE TABLE dbo.VoucherCode (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        VoucherId INT NOT NULL,
        Code VARCHAR(30) COLLATE Latin1_General_100_BIN2 NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_VoucherCode_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_VoucherCode PRIMARY KEY (Id),
        CONSTRAINT UQ_VoucherCode_TenantId_VoucherId_Id UNIQUE (TenantId, VoucherId, Id),
        CONSTRAINT UQ_VoucherCode_TenantId_Code UNIQUE (TenantId, Code),
        CONSTRAINT FK_VoucherCode_Voucher FOREIGN KEY (TenantId, VoucherId) REFERENCES dbo.Voucher (TenantId, Id),
        CONSTRAINT CK_VoucherCode_Code CHECK (LEN(Code) >= 3 AND Code NOT LIKE '%[^A-Z0-9-]%')
      );`;

// One row per value, with exactly one of the three. No row of a kind = every value of it.
const VOUCHER_SCOPE = `CREATE TABLE dbo.VoucherScope (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        VoucherId INT NOT NULL,
        CinemaId INT NULL,
        MovieId INT NULL,
        SeatCategoryId INT NULL,
        CONSTRAINT PK_VoucherScope PRIMARY KEY (Id),
        CONSTRAINT UQ_VoucherScope_TenantId_VoucherId_Value UNIQUE (TenantId, VoucherId, CinemaId, MovieId, SeatCategoryId),
        CONSTRAINT FK_VoucherScope_Voucher FOREIGN KEY (TenantId, VoucherId) REFERENCES dbo.Voucher (TenantId, Id),
        CONSTRAINT FK_VoucherScope_Cinema FOREIGN KEY (TenantId, CinemaId) REFERENCES dbo.Cinema (TenantId, Id),
        CONSTRAINT FK_VoucherScope_Movie FOREIGN KEY (TenantId, MovieId) REFERENCES dbo.Movie (TenantId, Id),
        CONSTRAINT FK_VoucherScope_SeatCategory FOREIGN KEY (TenantId, SeatCategoryId) REFERENCES dbo.SeatCategory (TenantId, Id),
        CONSTRAINT CK_VoucherScope_One CHECK (
          CASE WHEN CinemaId IS NULL THEN 0 ELSE 1 END + CASE WHEN MovieId IS NULL THEN 0 ELSE 1 END
          + CASE WHEN SeatCategoryId IS NULL THEN 0 ELSE 1 END = 1)
      );`;

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;
    await createTenantTable(qi, 'dbo.Voucher', VOUCHER);
    await createTenantTable(qi, 'dbo.VoucherCode', VOUCHER_CODE);
    await createTenantTable(qi, 'dbo.VoucherScope', VOUCHER_SCOPE);

    if (!(await columnExists(qi, 'dbo.SeatHold', 'VoucherId')))
      await run(qi, 'ALTER TABLE dbo.SeatHold ADD VoucherId INT NULL;');
    if (!(await columnExists(qi, 'dbo.SeatHold', 'VoucherCodeId')))
      await run(qi, 'ALTER TABLE dbo.SeatHold ADD VoucherCodeId INT NULL;');
    if (!(await columnExists(qi, 'dbo.SeatHold', 'DiscountPaise')))
      await run(
        qi,
        'ALTER TABLE dbo.SeatHold ADD DiscountPaise BIGINT NOT NULL CONSTRAINT DF_SeatHold_DiscountPaise DEFAULT 0;',
      );
    if (!(await columnExists(qi, 'dbo.Booking', 'DiscountPaise')))
      await run(
        qi,
        'ALTER TABLE dbo.Booking ADD DiscountPaise BIGINT NOT NULL CONSTRAINT DF_Booking_DiscountPaise DEFAULT 0;',
      );

    await addCheckedConstraint(qi, {
      table: 'dbo.SeatHold',
      name: 'FK_SeatHold_VoucherCode',
      badWhere:
        'VoucherCodeId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.VoucherCode c WHERE c.TenantId = [dbo].[SeatHold].TenantId AND c.VoucherId = [dbo].[SeatHold].VoucherId AND c.Id = [dbo].[SeatHold].VoucherCodeId)',
      sql: 'ALTER TABLE dbo.SeatHold ADD CONSTRAINT FK_SeatHold_VoucherCode FOREIGN KEY (TenantId, VoucherId, VoucherCodeId) REFERENCES dbo.VoucherCode (TenantId, VoucherId, Id);',
    });
    // A discount never without its code, nor a code without a discount.
    await addCheckedConstraint(qi, {
      table: 'dbo.SeatHold',
      name: 'CK_SeatHold_Voucher',
      badWhere:
        'NOT ((VoucherId IS NULL AND VoucherCodeId IS NULL AND DiscountPaise = 0) OR (VoucherId IS NOT NULL AND VoucherCodeId IS NOT NULL AND DiscountPaise > 0 AND DiscountPaise <= TotalPaise))',
      sql: 'ALTER TABLE dbo.SeatHold ADD CONSTRAINT CK_SeatHold_Voucher CHECK ((VoucherId IS NULL AND VoucherCodeId IS NULL AND DiscountPaise = 0) OR (VoucherId IS NOT NULL AND VoucherCodeId IS NOT NULL AND DiscountPaise > 0 AND DiscountPaise <= TotalPaise));',
    });
    await addCheckedConstraint(qi, {
      table: 'dbo.Booking',
      name: 'CK_Booking_Discount',
      badWhere: 'NOT (DiscountPaise >= 0 AND DiscountPaise <= TotalPaise)',
      sql: 'ALTER TABLE dbo.Booking ADD CONSTRAINT CK_Booking_Discount CHECK (DiscountPaise >= 0 AND DiscountPaise <= TotalPaise);',
    });

    // The uses of one code, and of one customer.
    await createIndex(
      qi,
      'dbo.SeatHold',
      'IX_SeatHold_TenantId_VoucherCodeId',
      'CREATE INDEX IX_SeatHold_TenantId_VoucherCodeId ON dbo.SeatHold (TenantId, VoucherCodeId) INCLUDE (Status) WHERE VoucherCodeId IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.SeatHold',
      'IX_SeatHold_TenantId_VoucherId_CustomerMobile',
      'CREATE INDEX IX_SeatHold_TenantId_VoucherId_CustomerMobile ON dbo.SeatHold (TenantId, VoucherId, CustomerMobile) INCLUDE (Status) WHERE VoucherId IS NOT NULL;',
    );
  },

  async down() {
    throw new Error('202612301200-vouchers: down() refuses to drop vouchers and the discounts of bookings');
  },
};
