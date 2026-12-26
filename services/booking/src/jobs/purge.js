'use strict';
// Retention purges (A5.7, A59; docs/architecture.md → Background jobs). Each table is purged in
// batches of BATCH_SIZE rows, one short transaction per batch (locks held for milliseconds, log
// growth bounded), each an index range on the column named below (migration
// 202612101100-purge-indexes). Every batch first takes an application lock with LockTimeout 0:
// if another instance holds it, this one skips the run instead of queueing (A60).
// They run under withSystemContext: the rows belong to every tenant (and to platform users).
const { runBatches } = require('@cbp/common/jobs');

// Under 5000: SQL Server tries to escalate to a table lock at about 5000 locks on one object, and
// a table lock on IdempotencyKey would stall every tenant's claims for the rest of the batch.
const BATCH_SIZE = 4000;
// One run deletes at most this many batches per table, so a large backlog after an outage is
// worked off over several runs instead of one long one.
const MAX_BATCHES = 200;

// Static SQL only; $batch is bound. A row is purged:
//  - IdempotencyKey: once expired (24 h after its claim). Claims also reclaim expired rows inline.
//  - RefreshToken: 7 days after it expired (kept a little for support questions). A row another
//    row still points at (ReplacedById) waits for that row: the self-FK must hold.
//  - PasswordResetToken: 7 days after it expired. Staff no longer get links (D95), so this clears
//    the old ones; the table waits for customer password resets.
//  - EmailOutbox: SENT, FAILED or SKIPPED rows 14 days after their last update. PENDING rows never: they
//    are still to be sent. Payloads can hold links, so they are not kept longer than needed.
//  - GuestSession: an hour after it ran out, unless it owns a hold or a booking (D113).
//  - SeatHold: never deleted. A hold that ended without a booking loses its contact details after 30 days (D140).
//  - PaymentWebhookEvent: 90 days after it came. By then it is finished or given up, a day at most.
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const PURGES = [
  {
    name: 'purgeIdempotencyKeys',
    // Every booking and payment call leaves a row: hourly keeps the table and each run small.
    intervalMs: HOUR_MS,
    sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:purge:IdempotencyKey', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  DELETE TOP ($batch) FROM dbo.IdempotencyKey WHERE ExpiresAtUtc < SYSUTCDATETIME();
  SET @n = @@ROWCOUNT;
END
SELECT @r AS locked, @n AS deleted;`,
  },
  {
    // Each rotation links old → new (ReplacedById, FK). The links into a batch are cleared first, so
    // a login's whole chain can go in one batch; nothing reads the link of an expired token.
    name: 'purgeRefreshTokens',
    sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:purge:RefreshToken', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  DECLARE @old TABLE (Id BIGINT NOT NULL PRIMARY KEY);
  INSERT INTO @old (Id)
  SELECT TOP ($batch) Id FROM dbo.RefreshToken WHERE ExpiresAtUtc < DATEADD(DAY, -7, SYSUTCDATETIME()) ORDER BY ExpiresAtUtc;
  UPDATE dbo.RefreshToken SET ReplacedById = NULL WHERE ReplacedById IN (SELECT Id FROM @old);
  DELETE FROM dbo.RefreshToken WHERE Id IN (SELECT Id FROM @old);
  SET @n = @@ROWCOUNT;
END
SELECT @r AS locked, @n AS deleted;`,
  },
  {
    name: 'purgePasswordResetTokens',
    sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:purge:PasswordResetToken', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  DELETE TOP ($batch) FROM dbo.PasswordResetToken WHERE ExpiresAtUtc < DATEADD(DAY, -7, SYSUTCDATETIME());
  SET @n = @@ROWCOUNT;
END
SELECT @r AS locked, @n AS deleted;`,
  },
  {
    name: 'purgeEmailOutbox',
    sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:purge:EmailOutbox', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  DELETE TOP ($batch) FROM dbo.EmailOutbox
  WHERE Status IN ('SENT', 'FAILED', 'SKIPPED') AND UpdatedAtUtc < DATEADD(DAY, -14, SYSUTCDATETIME());
  SET @n = @@ROWCOUNT;
END
SELECT @r AS locked, @n AS deleted;`,
  },
  {
    name: 'purgeWebhookEvents',
    sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:purge:PaymentWebhookEvent', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  DELETE TOP ($batch) FROM dbo.PaymentWebhookEvent WHERE ReceivedAtUtc < DATEADD(DAY, -90, SYSUTCDATETIME());
  SET @n = @@ROWCOUNT;
END
SELECT @r AS locked, @n AS deleted;`,
  },
  {
    // An hour's grace, so a hold being made in a session's last seconds never meets this. A session with a hold or a
    // booking stays, because they still belong to it; it is marked, so no later run reads it again (D128).
    // The index on GuestSessionId of holds and bookings answers the two checks.
    name: 'purgeGuestSessions',
    counts: 'checked',
    sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:purge:GuestSession', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  DECLARE @old TABLE (Id INT NOT NULL PRIMARY KEY, Keep BIT NOT NULL);
  INSERT INTO @old (Id, Keep)
  SELECT TOP ($batch) g.Id, CASE WHEN EXISTS (SELECT 1 FROM dbo.SeatHold h WHERE h.TenantId = g.TenantId AND h.GuestSessionId = g.Id)
      OR EXISTS (SELECT 1 FROM dbo.Booking b WHERE b.TenantId = g.TenantId AND b.GuestSessionId = g.Id) THEN 1 ELSE 0 END
    FROM dbo.GuestSession g
   WHERE g.IsKept = 0 AND g.ExpiresAtUtc < DATEADD(HOUR, -1, SYSUTCDATETIME())
   ORDER BY g.ExpiresAtUtc;
  SET @n = @@ROWCOUNT;
  UPDATE g SET IsKept = 1 FROM @old o JOIN dbo.GuestSession g ON g.Id = o.Id WHERE o.Keep = 1
  OPTION (LOOP JOIN);
  DELETE g FROM @old o JOIN dbo.GuestSession g ON g.Id = o.Id WHERE o.Keep = 0
  OPTION (LOOP JOIN);
END
SELECT @r AS locked, @n AS checked;`,
  },
  {
    // Kept while money is still open, because staff may have to call the customer: a payment on its way, one the
    // gateway has taken that isn't settled, a refund that hasn't reached the customer.
    name: 'blankHoldContacts',
    counts: 'blanked',
    sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:purge:SeatHoldContacts', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  UPDATE TOP ($batch) h SET CustomerName = NULL, CustomerMobile = NULL, CustomerEmail = NULL
    FROM dbo.SeatHold h
   WHERE h.Status IN ('RELEASED', 'EXPIRED') AND h.CustomerMobile IS NOT NULL
     AND h.EndedAtUtc < DATEADD(DAY, -30, SYSUTCDATETIME())
     AND NOT EXISTS (SELECT 1 FROM dbo.Payment p
          WHERE p.TenantId = h.TenantId AND p.HoldId = h.Id
            AND (p.Status IN ('CREATED', 'PENDING')
              OR (p.CaptureSeenAtUtc IS NOT NULL AND p.Status <> 'CAPTURED')
              OR (p.Outcome = 'REFUND_DUE' AND NOT EXISTS (SELECT 1 FROM dbo.Refund r
                   WHERE r.TenantId = p.TenantId AND r.PaymentId = p.Id AND r.Status IN ('SUCCEEDED', 'SETTLED_OUTSIDE')))));
  SET @n = @@ROWCOUNT;
END
SELECT @r AS locked, @n AS blanked;`,
  },
];

/** Purge one table. @returns {Promise<{ deleted: number, batches: number, skipped: boolean }>} (sessions: `checked`) */
const purge = (def, { batchSize = BATCH_SIZE, maxBatches = MAX_BATCHES } = {}) =>
  runBatches(def, { batchSize, maxBatches });

/** The purge jobs for the runner: daily unless the purge says otherwise. */
const purgeJobs = (opts) =>
  PURGES.map((def) => ({
    name: def.name,
    intervalMs: def.intervalMs || DAY_MS,
    run: () => purge(def, opts),
  }));

module.exports = { purge, purgeJobs, PURGES, BATCH_SIZE, MAX_BATCHES };
