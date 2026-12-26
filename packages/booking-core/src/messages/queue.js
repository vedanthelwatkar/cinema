'use strict';
// From a mark on a booking or refund to a row of EmailOutbox (D143). Selling a ticket, cancelling a show and settling a
// payment only leave the mark (EmailDueAtUtc, a column default), so an email can neither slow them down nor fail
// them. What the email is about is decided here: a booking that was cancelled before this ran gets the cancellation only.
//
// Only customers of our own website: BookMyShow and the like, and the box office, tell their buyers themselves.
// Nothing is queued without an address, when the company has switched the kind off, or when the show is over.
// LOOP JOIN also for the inserts: otherwise SQL Server may check the foreign key by reading the whole parent table, and wait
// for a sale in progress. READPAST: a booking somebody is changing right now is left for the next run instead of waited for.

const QUEUE_BOOKING_EMAILS = {
  name: 'queueBookingEmails',
  counts: 'seen',
  sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:queueEmails:Booking', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  DECLARE @due TABLE (Id BIGINT NOT NULL PRIMARY KEY, EmailDueAtUtc DATETIME2(3) NOT NULL);
  DECLARE @seen TABLE (Id BIGINT NOT NULL PRIMARY KEY, TenantId INT NOT NULL, ShowId INT NOT NULL, TemplateKey VARCHAR(50) NOT NULL, Email NVARCHAR(254) NULL);
  INSERT INTO @due (Id, EmailDueAtUtc)
  SELECT TOP ($batch) Id, EmailDueAtUtc FROM dbo.Booking WHERE EmailDueAtUtc IS NOT NULL ORDER BY EmailDueAtUtc;
  UPDATE b SET EmailDueAtUtc = NULL
  OUTPUT INSERTED.Id, INSERTED.TenantId, INSERTED.ShowId, CASE INSERTED.Status WHEN 'CANCELLED' THEN 'BOOKING_CANCELLED' ELSE 'BOOKING_CONFIRMED' END,
         CASE WHEN INSERTED.GuestSessionId IS NOT NULL THEN INSERTED.CustomerEmail END
    INTO @seen (Id, TenantId, ShowId, TemplateKey, Email)
    FROM @due d
    JOIN dbo.Booking b WITH (ROWLOCK, READPAST) ON b.Id = d.Id
   WHERE b.EmailDueAtUtc = d.EmailDueAtUtc
  OPTION (LOOP JOIN, MAXDOP 1);
  SET @n = @@ROWCOUNT;
  INSERT INTO dbo.EmailOutbox (TenantId, [To], TemplateKey, PayloadJson, BookingId, NotAfterUtc)
  SELECT s.TenantId, s.Email, s.TemplateKey, N'{}', s.Id, sh.EndsAtUtc
    FROM @seen s
    JOIN dbo.Show sh ON sh.TenantId = s.TenantId AND sh.Id = s.ShowId
   WHERE s.Email <> N'' AND sh.EndsAtUtc > SYSUTCDATETIME()
     AND NOT EXISTS (SELECT 1 FROM dbo.TenantSetting t WHERE t.TenantId = s.TenantId AND t.[Key] = 'EMAIL_' + s.TemplateKey AND t.Value = N'0')
     AND NOT EXISTS (SELECT 1 FROM dbo.EmailOutbox o WHERE o.TenantId = s.TenantId AND o.BookingId = s.Id AND o.TemplateKey = s.TemplateKey)
  OPTION (LOOP JOIN, MAXDOP 1);
END
SELECT @r AS locked, @n AS seen;`,
};

// Not when all the money had gone back at the gateway before we could: we return nothing then.
const QUEUE_REFUND_EMAILS = {
  name: 'queueRefundEmails',
  counts: 'seen',
  sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:queueEmails:Refund', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  DECLARE @due TABLE (Id BIGINT NOT NULL PRIMARY KEY, EmailDueAtUtc DATETIME2(3) NOT NULL);
  DECLARE @seen TABLE (Id BIGINT NOT NULL PRIMARY KEY, TenantId INT NOT NULL, PaymentId BIGINT NOT NULL, Status VARCHAR(20) NOT NULL);
  INSERT INTO @due (Id, EmailDueAtUtc)
  SELECT TOP ($batch) Id, EmailDueAtUtc FROM dbo.Refund WHERE EmailDueAtUtc IS NOT NULL ORDER BY EmailDueAtUtc;
  UPDATE r SET EmailDueAtUtc = NULL
  OUTPUT INSERTED.Id, INSERTED.TenantId, INSERTED.PaymentId, INSERTED.Status INTO @seen (Id, TenantId, PaymentId, Status)
    FROM @due d
    JOIN dbo.Refund r WITH (ROWLOCK, READPAST) ON r.Id = d.Id
   WHERE r.EmailDueAtUtc = d.EmailDueAtUtc
  OPTION (LOOP JOIN, MAXDOP 1);
  SET @n = @@ROWCOUNT;
  INSERT INTO dbo.EmailOutbox (TenantId, [To], TemplateKey, PayloadJson, RefundId, NotAfterUtc)
  SELECT s.TenantId, h.CustomerEmail, 'PAYMENT_RETURNED', N'{}', s.Id, sh.EndsAtUtc
    FROM @seen s
    JOIN dbo.Payment p ON p.TenantId = s.TenantId AND p.Id = s.PaymentId
    JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId
    JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
   WHERE h.GuestSessionId IS NOT NULL AND h.CustomerEmail <> N'' AND sh.EndsAtUtc > SYSUTCDATETIME()
     AND s.Status <> 'SETTLED_OUTSIDE'
     AND NOT EXISTS (SELECT 1 FROM dbo.TenantSetting t WHERE t.TenantId = s.TenantId AND t.[Key] = 'EMAIL_PAYMENT_RETURNED' AND t.Value = N'0')
     AND NOT EXISTS (SELECT 1 FROM dbo.EmailOutbox o WHERE o.TenantId = s.TenantId AND o.RefundId = s.Id)
  OPTION (LOOP JOIN, MAXDOP 1);
END
SELECT @r AS locked, @n AS seen;`,
};

// Also while no mail server is set, so nothing waits for ever. Not one that is being sent (its next try is ahead).
const SKIP_LATE_EMAILS = {
  name: 'skipLateEmails',
  counts: 'late',
  sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:skipLateEmails', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  UPDATE TOP ($batch) dbo.EmailOutbox SET Status = 'SKIPPED', LastError = N'The show is over', UpdatedAtUtc = SYSUTCDATETIME()
   WHERE Status = 'PENDING' AND NotAfterUtc <= SYSUTCDATETIME() AND NextAttemptAtUtc <= SYSUTCDATETIME();
  SET @n = @@ROWCOUNT;
END
SELECT @r AS locked, @n AS late;`,
};

module.exports = { QUEUE_BOOKING_EMAILS, QUEUE_REFUND_EMAILS, SKIP_LATE_EMAILS };
