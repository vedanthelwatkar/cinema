'use strict';
// The jobs that are one statement per batch, for every company (runBatches in @cbp/common/jobs).
// Static SQL only; $batch is bound.

// OPEN → CLOSED 30 minutes after the start, later when online booking goes on longer (D126), and always at the end
// of the show (docs/backoffice.md → One state).
// A show somebody is changing or buying a seat of at that moment is skipped and closed by the next run. That
// needs all three: XLOCK, because an update lock gets past a buyer's shared lock and then waits; and the row found by
// its primary key, because READPAST skips only where the row is read, not where it is written. Audited like a close by staff, without a user.
const CLOSE_SHOWS = {
  name: 'closeShows',
  counts: 'closed',
  sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:closeShows', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  DECLARE @closed TABLE (TenantId INT NOT NULL, Id INT NOT NULL PRIMARY KEY);
  -- Checked again in the update: a show may be taken off sale, moved and opened again in between.
  DECLARE @due TABLE (Id INT NOT NULL PRIMARY KEY);
  INSERT INTO @due (Id)
  SELECT sh.Id FROM dbo.Show sh
   WHERE sh.Status = 'OPEN' AND sh.StartsAtUtc <= SYSUTCDATETIME()
     AND (sh.EndsAtUtc <= SYSUTCDATETIME() OR (sh.StartsAtUtc <= DATEADD(MINUTE, -30, SYSUTCDATETIME())
       AND DATEADD(MINUTE, sh.BookingClosesMinutes, sh.StartsAtUtc) <= SYSUTCDATETIME()));
  UPDATE TOP ($batch) sh
     SET Status = 'CLOSED', UpdatedAtUtc = SYSUTCDATETIME(), UpdatedBy = NULL
  OUTPUT INSERTED.TenantId, INSERTED.Id INTO @closed (TenantId, Id)
    FROM @due d JOIN dbo.Show sh WITH (INDEX (PK_Show), FORCESEEK, ROWLOCK, XLOCK, READPAST) ON sh.Id = d.Id
   WHERE sh.Status = 'OPEN' AND sh.StartsAtUtc <= SYSUTCDATETIME()
     AND (sh.EndsAtUtc <= SYSUTCDATETIME() OR (sh.StartsAtUtc <= DATEADD(MINUTE, -30, SYSUTCDATETIME())
       AND DATEADD(MINUTE, sh.BookingClosesMinutes, sh.StartsAtUtc) <= SYSUTCDATETIME()))
  OPTION (LOOP JOIN, MAXDOP 1);
  SET @n = @@ROWCOUNT;
  INSERT INTO dbo.AuditLog (TenantId, Action, Entity, EntityId, BeforeJson, AfterJson)
  SELECT TenantId, 'SHOW_CLOSED', 'Show', CAST(Id AS VARCHAR(64)), N'{"status":"OPEN"}', N'{"status":"CLOSED"}' FROM @closed;
END
SELECT @r AS locked, @n AS closed;`,
};

// The seats and online quotas of shows that ended more than 90 days ago (D105, D111). A show without any left is
// marked, and the index holds only shows without the mark, so no run reads an old show twice (D128). A draft is
// left out: it can still get a new date.
// 200 shows at a time: normally more seats than a batch, and few enough quota rows for one statement. A batch
// of tiny shows can come up short and end the run early; the next hour goes on.
// LOOP JOIN: never a scan of the whole table. Lock escalation is off on ShowSeat (D97).
const PURGE_SHOW_SEATS = {
  name: 'purgeShowSeats',
  sql: `
DECLARE @r INT, @n INT = 0;
EXEC @r = sp_getapplock @Resource = 'job:purge:ShowSeat', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  DECLARE @old TABLE (Id INT NOT NULL PRIMARY KEY, TenantId INT NOT NULL);
  INSERT INTO @old (Id, TenantId)
  SELECT TOP (200) sh.Id, sh.TenantId FROM dbo.Show sh
   WHERE sh.SeatsPurgedAtUtc IS NULL AND sh.Status <> 'DRAFT' AND sh.EndsAtUtc < DATEADD(DAY, -90, SYSUTCDATETIME())
   ORDER BY sh.EndsAtUtc;
  DELETE q
    FROM @old o JOIN dbo.ShowOnlineQuota q ON q.TenantId = o.TenantId AND q.ShowId = o.Id
  OPTION (LOOP JOIN);
  DELETE TOP ($batch) ss
    FROM @old o JOIN dbo.ShowSeat ss ON ss.TenantId = o.TenantId AND ss.ShowId = o.Id
  OPTION (LOOP JOIN);
  SET @n = @@ROWCOUNT;
  UPDATE sh SET SeatsPurgedAtUtc = SYSUTCDATETIME()
    FROM @old o JOIN dbo.Show sh ON sh.Id = o.Id
   WHERE NOT EXISTS (SELECT 1 FROM dbo.ShowSeat ss WHERE ss.TenantId = o.TenantId AND ss.ShowId = o.Id)
  OPTION (LOOP JOIN);
END
SELECT @r AS locked, @n AS deleted;`,
};

module.exports = { CLOSE_SHOWS, PURGE_SHOW_SEATS };
