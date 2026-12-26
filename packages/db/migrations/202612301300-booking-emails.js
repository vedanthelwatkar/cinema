'use strict';
// Booking emails (D143, packages/booking-core/src/messages). A new booking, a cancelled one and a new refund are marked
// with the time an email about them became due; a job turns the mark into a row of EmailOutbox. The mark is a column
// default, so selling a ticket runs no extra statement. Bookings and refunds from before this migration get no mark:
// a default on a nullable column leaves existing rows NULL.
const {
  addConstraint,
  columnExists,
  createIndex,
  indexExists,
  replaceCheck,
  run,
} = require('../src/migrationHelpers');

const OUTBOX = 'dbo.EmailOutbox';

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    if (!(await columnExists(qi, 'dbo.Booking', 'EmailDueAtUtc')))
      await run(
        qi,
        'ALTER TABLE dbo.Booking ADD EmailDueAtUtc DATETIME2(3) NULL CONSTRAINT DF_Booking_EmailDueAtUtc DEFAULT SYSUTCDATETIME();',
      );
    if (!(await columnExists(qi, 'dbo.Refund', 'EmailDueAtUtc')))
      await run(
        qi,
        'ALTER TABLE dbo.Refund ADD EmailDueAtUtc DATETIME2(3) NULL CONSTRAINT DF_Refund_EmailDueAtUtc DEFAULT SYSUTCDATETIME();',
      );
    // Across companies, like the other job indexes, and nearly empty: a row leaves as soon as the job has seen it.
    await createIndex(
      qi,
      'dbo.Booking',
      'IX_Booking_EmailDueAtUtc',
      'CREATE INDEX IX_Booking_EmailDueAtUtc ON dbo.Booking (EmailDueAtUtc) INCLUDE (TenantId) WHERE EmailDueAtUtc IS NOT NULL;',
    );
    await createIndex(
      qi,
      'dbo.Refund',
      'IX_Refund_EmailDueAtUtc',
      'CREATE INDEX IX_Refund_EmailDueAtUtc ON dbo.Refund (EmailDueAtUtc) INCLUDE (TenantId) WHERE EmailDueAtUtc IS NOT NULL;',
    );

    // What the email is about: its text is made from the booking when it is sent, so nothing is copied here.
    if (!(await columnExists(qi, OUTBOX, 'BookingId')))
      await run(qi, 'ALTER TABLE dbo.EmailOutbox ADD BookingId BIGINT NULL;');
    if (!(await columnExists(qi, OUTBOX, 'RefundId')))
      await run(qi, 'ALTER TABLE dbo.EmailOutbox ADD RefundId BIGINT NULL;');
    // The end of the show: after it the email isn't sent any more.
    if (!(await columnExists(qi, OUTBOX, 'NotAfterUtc')))
      await run(qi, 'ALTER TABLE dbo.EmailOutbox ADD NotAfterUtc DATETIME2(3) NULL;');
    await addConstraint(
      qi,
      'dbo.UQ_Refund_TenantId_Id',
      'ALTER TABLE dbo.Refund ADD CONSTRAINT UQ_Refund_TenantId_Id UNIQUE (TenantId, Id);',
    );
    await addConstraint(
      qi,
      'dbo.FK_EmailOutbox_Booking',
      'ALTER TABLE dbo.EmailOutbox ADD CONSTRAINT FK_EmailOutbox_Booking FOREIGN KEY (TenantId, BookingId) REFERENCES dbo.Booking (TenantId, Id);',
    );
    await addConstraint(
      qi,
      'dbo.FK_EmailOutbox_Refund',
      'ALTER TABLE dbo.EmailOutbox ADD CONSTRAINT FK_EmailOutbox_Refund FOREIGN KEY (TenantId, RefundId) REFERENCES dbo.Refund (TenantId, Id);',
    );
    // Each kind of email once per booking, and one per refund.
    await createIndex(
      qi,
      OUTBOX,
      'UQ_EmailOutbox_TenantId_BookingId_TemplateKey',
      'CREATE UNIQUE INDEX UQ_EmailOutbox_TenantId_BookingId_TemplateKey ON dbo.EmailOutbox (TenantId, BookingId, TemplateKey) WHERE BookingId IS NOT NULL;',
    );
    await createIndex(
      qi,
      OUTBOX,
      'UQ_EmailOutbox_TenantId_RefundId',
      'CREATE UNIQUE INDEX UQ_EmailOutbox_TenantId_RefundId ON dbo.EmailOutbox (TenantId, RefundId) WHERE RefundId IS NOT NULL;',
    );
    await createIndex(
      qi,
      OUTBOX,
      'IX_EmailOutbox_NotAfterUtc',
      "CREATE INDEX IX_EmailOutbox_NotAfterUtc ON dbo.EmailOutbox (NotAfterUtc) INCLUDE (NextAttemptAtUtc) WHERE Status = 'PENDING' AND NotAfterUtc IS NOT NULL;",
    );

    // The sender takes a few of each company, so one with a long queue doesn't hold up the others.
    await createIndex(
      qi,
      OUTBOX,
      'IX_EmailOutbox_TenantId_NextAttemptAtUtc',
      "CREATE INDEX IX_EmailOutbox_TenantId_NextAttemptAtUtc ON dbo.EmailOutbox (TenantId, NextAttemptAtUtc) INCLUDE (NotAfterUtc, BookingId, RefundId) WHERE Status = 'PENDING';",
    );
    if (await indexExists(qi, OUTBOX, 'IX_EmailOutbox_NextAttemptAtUtc'))
      await run(qi, 'DROP INDEX IX_EmailOutbox_NextAttemptAtUtc ON dbo.EmailOutbox;');

    // SKIPPED: not sent on purpose (the show is over, the kind was switched off, the booking was cancelled meanwhile).
    // CONSTRAINT CK_EmailOutbox_Status CHECK (Status IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED'))
    await replaceCheck(qi, {
      table: OUTBOX,
      name: 'CK_EmailOutbox_Status',
      check: "(Status IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED'))",
      badWhere: "Status NOT IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED')",
    });
    // For the purge, which now deletes these too.
    await createIndex(
      qi,
      OUTBOX,
      'IX_EmailOutbox_UpdatedAtUtc_Finished',
      "CREATE INDEX IX_EmailOutbox_UpdatedAtUtc_Finished ON dbo.EmailOutbox (UpdatedAtUtc) WHERE Status IN ('SENT', 'FAILED', 'SKIPPED');",
    );
    if (await indexExists(qi, OUTBOX, 'IX_EmailOutbox_UpdatedAtUtc_Done'))
      await run(qi, 'DROP INDEX IX_EmailOutbox_UpdatedAtUtc_Done ON dbo.EmailOutbox;');
  },

  async down() {
    throw new Error('202612301300-booking-emails: down() refuses to drop columns that hold data');
  },
};
