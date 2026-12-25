'use strict';
// Payments (docs/payments.md, docs/database.md → Booking & payments; D116, D128, D132): a company's gateway account, one
// payment per gateway order and hold, the gateway's webhook events, and the refund of money that got no ticket. What must
// never be stored is refused here and not only in the code: captured money without an outcome, a ticket for another
// amount, another hold's ticket, two
// payments for one booking, two refunds of one payment, a refund for a payment that got its ticket.
// These rules let "unknown" pass, so a column that may be empty is compared through ISNULL.
const { addConstraint, createIndex, createTenantTable } = require('../src/migrationHelpers');

const PAYMENT_GATEWAY_CONFIG = `CREATE TABLE dbo.PaymentGatewayConfig (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        PublicId UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_PaymentGatewayConfig_PublicId DEFAULT NEWID(),
        CompanyId INT NULL,
        Provider VARCHAR(20) NOT NULL,
        Environment VARCHAR(10) NOT NULL,
        MerchantId VARCHAR(100) COLLATE Latin1_General_100_BIN2 NOT NULL,
        SecretEncrypted VARCHAR(1000) COLLATE Latin1_General_100_BIN2 NOT NULL,
        SecretOldEncrypted VARCHAR(1000) COLLATE Latin1_General_100_BIN2 NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_PaymentGatewayConfig_IsActive DEFAULT 1,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_PaymentGatewayConfig_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_PaymentGatewayConfig_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_PaymentGatewayConfig PRIMARY KEY (Id),
        CONSTRAINT UQ_PaymentGatewayConfig_TenantId_Id_Provider UNIQUE (TenantId, Id, Provider),
        CONSTRAINT UQ_PaymentGatewayConfig_PublicId UNIQUE (PublicId),
        CONSTRAINT FK_PaymentGatewayConfig_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_PaymentGatewayConfig_Company FOREIGN KEY (TenantId, CompanyId) REFERENCES dbo.Company (TenantId, Id),
        CONSTRAINT CK_PaymentGatewayConfig_Provider CHECK (Provider IN ('CASHFREE')),
        CONSTRAINT CK_PaymentGatewayConfig_Environment CHECK (Environment IN ('SANDBOX', 'PRODUCTION')),
        CONSTRAINT CK_PaymentGatewayConfig_MerchantId CHECK (LEN(MerchantId) > 0),
        CONSTRAINT CK_PaymentGatewayConfig_Sealed CHECK (SecretEncrypted LIKE 'gcm2:%' AND (SecretOldEncrypted IS NULL OR SecretOldEncrypted LIKE 'gcm2:%'))
      );`;

const PAYMENT = `CREATE TABLE dbo.Payment (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        PublicId UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_Payment_PublicId DEFAULT NEWID(),
        HoldId BIGINT NOT NULL,
        BookingId BIGINT NULL,
        Provider VARCHAR(20) NOT NULL,
        PaymentGatewayConfigId INT NULL,
        GatewayOrderId VARCHAR(100) COLLATE Latin1_General_100_BIN2 NULL,
        GatewayPaymentId VARCHAR(100) COLLATE Latin1_General_100_BIN2 NULL,
        DuplicateOfId BIGINT NULL,
        PaymentModeId INT NULL,
        Reference NVARCHAR(64) NULL,
        Status VARCHAR(10) NOT NULL CONSTRAINT DF_Payment_Status DEFAULT 'CREATED',
        Outcome VARCHAR(10) NULL,
        OutcomeReason VARCHAR(20) NULL,
        Currency CHAR(3) NOT NULL,
        AmountPaise BIGINT NOT NULL,
        DiscountPaise BIGINT NOT NULL CONSTRAINT DF_Payment_DiscountPaise DEFAULT 0,
        CapturedPaise BIGINT NULL,
        CapturedCurrency CHAR(3) NULL,
        CaptureSeenAtUtc DATETIME2(3) NULL,
        Method VARCHAR(30) NULL,
        OrderRequestedAtUtc DATETIME2(3) NULL,
        OrderExpiresAtUtc DATETIME2(3) NULL,
        NextCheckAtUtc DATETIME2(3) NULL,
        LastCheckedAtUtc DATETIME2(3) NULL,
        FailedTries INT NOT NULL CONSTRAINT DF_Payment_FailedTries DEFAULT 0,
        LastError NVARCHAR(300) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Payment_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Payment_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_Payment PRIMARY KEY (Id),
        CONSTRAINT UQ_Payment_TenantId_Id_Outcome UNIQUE (TenantId, Id, Outcome),
        CONSTRAINT UQ_Payment_TenantId_HoldId_Id UNIQUE (TenantId, HoldId, Id),
        CONSTRAINT UQ_Payment_TenantId_PublicId UNIQUE (TenantId, PublicId),
        CONSTRAINT FK_Payment_SeatHold FOREIGN KEY (TenantId, HoldId) REFERENCES dbo.SeatHold (TenantId, Id),
        CONSTRAINT FK_Payment_Booking FOREIGN KEY (TenantId, HoldId, BookingId) REFERENCES dbo.Booking (TenantId, HoldId, Id),
        CONSTRAINT FK_Payment_PaymentGatewayConfig FOREIGN KEY (TenantId, PaymentGatewayConfigId, Provider) REFERENCES dbo.PaymentGatewayConfig (TenantId, Id, Provider),
        CONSTRAINT FK_Payment_DuplicateOf FOREIGN KEY (TenantId, HoldId, DuplicateOfId) REFERENCES dbo.Payment (TenantId, HoldId, Id),
        CONSTRAINT FK_Payment_PaymentMode FOREIGN KEY (PaymentModeId) REFERENCES Master.PaymentMode (PaymentModeId),
        CONSTRAINT CK_Payment_Provider CHECK (Provider IN ('CASHFREE', 'PARTNER', 'OFFLINE')),
        CONSTRAINT CK_Payment_Status CHECK (Status IN ('CREATED', 'PENDING', 'FAILED', 'EXPIRED', 'CAPTURED')),
        CONSTRAINT CK_Payment_Outcome CHECK (Outcome IN ('BOOKED', 'REFUND_DUE')),
        CONSTRAINT CK_Payment_OutcomeReason CHECK (OutcomeReason IN ('HOLD_ENDED', 'SEATS_LOST', 'SHOW_CANCELLED', 'SHOW_OVER', 'REFUNDED_OUTSIDE', 'ALREADY_BOOKED', 'AMOUNT_MISMATCH', 'DUPLICATE_CAPTURE')),
        CONSTRAINT CK_Payment_Amounts CHECK (AmountPaise > 0 AND DiscountPaise >= 0 AND (CapturedPaise IS NULL OR CapturedPaise > 0)),
        CONSTRAINT CK_Payment_Settled CHECK ((Status <> 'CAPTURED' AND Outcome IS NULL AND OutcomeReason IS NULL AND BookingId IS NULL)
          OR (Status = 'CAPTURED' AND ISNULL(Outcome, '') = 'BOOKED' AND OutcomeReason IS NULL AND BookingId IS NOT NULL
              AND ISNULL(CapturedPaise, 0) = AmountPaise AND ISNULL(CapturedCurrency, '') = Currency)
          OR (Status = 'CAPTURED' AND ISNULL(Outcome, '') = 'REFUND_DUE' AND OutcomeReason IS NOT NULL AND BookingId IS NULL)),
        CONSTRAINT CK_Payment_Captured CHECK ((CaptureSeenAtUtc IS NULL AND CapturedPaise IS NULL AND CapturedCurrency IS NULL AND GatewayPaymentId IS NULL AND Status <> 'CAPTURED')
          OR (CaptureSeenAtUtc IS NOT NULL AND CapturedPaise IS NOT NULL AND CapturedCurrency IS NOT NULL)),
        CONSTRAINT CK_Payment_Gateway CHECK ((Provider NOT IN ('PARTNER', 'OFFLINE') AND PaymentGatewayConfigId IS NOT NULL AND OrderExpiresAtUtc IS NOT NULL
              AND PaymentModeId IS NULL AND Reference IS NULL
              AND (Status <> 'PENDING' OR GatewayOrderId IS NOT NULL)
              AND (CaptureSeenAtUtc IS NULL OR (GatewayOrderId IS NOT NULL AND GatewayPaymentId IS NOT NULL)))
          OR (Provider IN ('PARTNER', 'OFFLINE') AND ISNULL(Outcome, '') = 'BOOKED' AND PaymentGatewayConfigId IS NULL AND GatewayOrderId IS NULL
              AND GatewayPaymentId IS NULL AND OrderExpiresAtUtc IS NULL AND NextCheckAtUtc IS NULL
              AND ((Provider = 'PARTNER' AND Reference IS NOT NULL) OR (Provider = 'OFFLINE' AND PaymentModeId IS NOT NULL)))),
        CONSTRAINT CK_Payment_Duplicate CHECK ((DuplicateOfId IS NULL AND ISNULL(OutcomeReason, '') <> 'DUPLICATE_CAPTURE')
          OR (DuplicateOfId IS NOT NULL AND DuplicateOfId <> Id AND ISNULL(OutcomeReason, '') = 'DUPLICATE_CAPTURE')),
        CONSTRAINT CK_Payment_NextCheck CHECK (NextCheckAtUtc IS NOT NULL OR Status = 'CAPTURED' OR (Status IN ('FAILED', 'EXPIRED') AND CaptureSeenAtUtc IS NULL))
      );`;

const PAYMENT_WEBHOOK_EVENT = `CREATE TABLE dbo.PaymentWebhookEvent (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        PaymentGatewayConfigId INT NOT NULL,
        Provider VARCHAR(20) NOT NULL,
        EventId VARCHAR(100) COLLATE Latin1_General_100_BIN2 NOT NULL,
        EventType VARCHAR(60) NOT NULL,
        GatewayOrderId VARCHAR(100) COLLATE Latin1_General_100_BIN2 NULL,
        Receipt VARCHAR(100) COLLATE Latin1_General_100_BIN2 NULL,
        ReceivedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_PaymentWebhookEvent_ReceivedAtUtc DEFAULT SYSUTCDATETIME(),
        ProcessedAtUtc DATETIME2(3) NULL,
        NextTryAtUtc DATETIME2(3) NULL CONSTRAINT DF_PaymentWebhookEvent_NextTryAtUtc DEFAULT DATEADD(SECOND, 20, SYSUTCDATETIME()),
        CONSTRAINT PK_PaymentWebhookEvent PRIMARY KEY (Id),
        CONSTRAINT UQ_PaymentWebhookEvent_TenantId_Provider_EventId UNIQUE (TenantId, Provider, EventId),
        CONSTRAINT FK_PaymentWebhookEvent_PaymentGatewayConfig FOREIGN KEY (TenantId, PaymentGatewayConfigId, Provider) REFERENCES dbo.PaymentGatewayConfig (TenantId, Id, Provider),
        CONSTRAINT CK_PaymentWebhookEvent_Processed CHECK (ProcessedAtUtc IS NULL OR NextTryAtUtc IS NULL)
      );`;

const REFUND = `CREATE TABLE dbo.Refund (
        Id BIGINT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        PublicId UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_Refund_PublicId DEFAULT NEWID(),
        PaymentId BIGINT NOT NULL,
        PaymentOutcome VARCHAR(10) NOT NULL CONSTRAINT DF_Refund_PaymentOutcome DEFAULT 'REFUND_DUE',
        AmountPaise BIGINT NOT NULL,
        Status VARCHAR(15) NOT NULL CONSTRAINT DF_Refund_Status DEFAULT 'PENDING',
        Attempt SMALLINT NOT NULL CONSTRAINT DF_Refund_Attempt DEFAULT 1,
        GatewayRefundId VARCHAR(100) COLLATE Latin1_General_100_BIN2 NULL,
        NextAttemptAtUtc DATETIME2(3) NULL,
        FailedTries INT NOT NULL CONSTRAINT DF_Refund_FailedTries DEFAULT 0,
        LastError NVARCHAR(300) NULL,
        CompletedAtUtc DATETIME2(3) NULL,
        SettledOutsideRef NVARCHAR(100) NULL,
        SettledOutsideBy INT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Refund_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_Refund_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_Refund PRIMARY KEY (Id),
        CONSTRAINT UQ_Refund_TenantId_PublicId UNIQUE (TenantId, PublicId),
        CONSTRAINT UQ_Refund_TenantId_PaymentId UNIQUE (TenantId, PaymentId),
        CONSTRAINT FK_Refund_Payment FOREIGN KEY (TenantId, PaymentId, PaymentOutcome) REFERENCES dbo.Payment (TenantId, Id, Outcome),
        CONSTRAINT CK_Refund_PaymentOutcome CHECK (PaymentOutcome = 'REFUND_DUE'),
        CONSTRAINT CK_Refund_Status CHECK (Status IN ('PENDING', 'SENT', 'SUCCEEDED', 'FAILED', 'SETTLED_OUTSIDE')),
        CONSTRAINT CK_Refund_Amount CHECK (AmountPaise > 0 AND Attempt > 0),
        CONSTRAINT CK_Refund_NextAttempt CHECK ((Status IN ('PENDING', 'SENT') AND NextAttemptAtUtc IS NOT NULL) OR (Status NOT IN ('PENDING', 'SENT') AND NextAttemptAtUtc IS NULL)),
        CONSTRAINT CK_Refund_Completed CHECK ((Status IN ('SUCCEEDED', 'SETTLED_OUTSIDE') AND CompletedAtUtc IS NOT NULL) OR (Status NOT IN ('SUCCEEDED', 'SETTLED_OUTSIDE') AND CompletedAtUtc IS NULL)),
        CONSTRAINT CK_Refund_SettledOutside CHECK ((Status = 'SETTLED_OUTSIDE' AND (SettledOutsideBy IS NULL OR SettledOutsideRef IS NOT NULL)) OR (SettledOutsideRef IS NULL AND SettledOutsideBy IS NULL))
      );`;

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTenantTable(qi, 'dbo.PaymentGatewayConfig', PAYMENT_GATEWAY_CONFIG);
    // One account in use per company (or for all of them) and environment: an empty CompanyId counts as a value here.
    await createIndex(
      qi,
      'dbo.PaymentGatewayConfig',
      'UQ_PaymentGatewayConfig_TenantId_CompanyId_Environment_Active',
      'CREATE UNIQUE INDEX UQ_PaymentGatewayConfig_TenantId_CompanyId_Environment_Active ON dbo.PaymentGatewayConfig (TenantId, CompanyId, Environment) WHERE IsActive = 1;',
    );

    // So a payment can only name the booking of its own hold.
    await addConstraint(
      qi,
      'UQ_Booking_TenantId_HoldId_Id',
      'ALTER TABLE dbo.Booking ADD CONSTRAINT UQ_Booking_TenantId_HoldId_Id UNIQUE (TenantId, HoldId, Id);',
    );
    await createTenantTable(qi, 'dbo.Payment', PAYMENT);
    // One live payment per hold.
    await createIndex(
      qi,
      'dbo.Payment',
      'UQ_Payment_TenantId_HoldId_Live',
      "CREATE UNIQUE INDEX UQ_Payment_TenantId_HoldId_Live ON dbo.Payment (TenantId, HoldId) WHERE Status IN ('CREATED', 'PENDING');",
    );
    // One payment per booking: a second one is a refund, never the same ticket again.
    await createIndex(
      qi,
      'dbo.Payment',
      'UQ_Payment_TenantId_BookingId',
      'CREATE UNIQUE INDEX UQ_Payment_TenantId_BookingId ON dbo.Payment (TenantId, BookingId) WHERE BookingId IS NOT NULL;',
    );
    // A duplicate capture is a row of its own with the same order.
    await createIndex(
      qi,
      'dbo.Payment',
      'UQ_Payment_TenantId_Provider_GatewayOrderId',
      'CREATE UNIQUE INDEX UQ_Payment_TenantId_Provider_GatewayOrderId ON dbo.Payment (TenantId, Provider, GatewayOrderId) WHERE GatewayOrderId IS NOT NULL AND DuplicateOfId IS NULL;',
    );
    // The same capture is settled once.
    await createIndex(
      qi,
      'dbo.Payment',
      'UQ_Payment_TenantId_Provider_GatewayPaymentId',
      'CREATE UNIQUE INDEX UQ_Payment_TenantId_Provider_GatewayPaymentId ON dbo.Payment (TenantId, Provider, GatewayPaymentId) WHERE GatewayPaymentId IS NOT NULL;',
    );
    // The reconciliation job, across companies.
    await createIndex(
      qi,
      'dbo.Payment',
      'IX_Payment_NextCheckAtUtc',
      'CREATE INDEX IX_Payment_NextCheckAtUtc ON dbo.Payment (NextCheckAtUtc) INCLUDE (TenantId, OrderExpiresAtUtc) WHERE NextCheckAtUtc IS NOT NULL;',
    );

    await createTenantTable(qi, 'dbo.PaymentWebhookEvent', PAYMENT_WEBHOOK_EVENT);
    // Events nobody finished, and the clean-up of old ones: both across companies.
    await createIndex(
      qi,
      'dbo.PaymentWebhookEvent',
      'IX_PaymentWebhookEvent_NextTryAtUtc',
      'CREATE INDEX IX_PaymentWebhookEvent_NextTryAtUtc ON dbo.PaymentWebhookEvent (NextTryAtUtc) INCLUDE (TenantId) WHERE NextTryAtUtc IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.PaymentWebhookEvent',
      'IX_PaymentWebhookEvent_ReceivedAtUtc',
      'CREATE INDEX IX_PaymentWebhookEvent_ReceivedAtUtc ON dbo.PaymentWebhookEvent (ReceivedAtUtc);',
    );

    await createTenantTable(qi, 'dbo.Refund', REFUND);
    // The refund job, across companies.
    await createIndex(
      qi,
      'dbo.Refund',
      'IX_Refund_NextAttemptAtUtc',
      'CREATE INDEX IX_Refund_NextAttemptAtUtc ON dbo.Refund (NextAttemptAtUtc) INCLUDE (TenantId) WHERE NextAttemptAtUtc IS NOT NULL;',
    );
  },

  async down() {
    throw new Error('202612301100-payments: down() refuses to drop payments, refunds and gateway accounts');
  },
};
