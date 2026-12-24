'use strict';
// Ending holds that ran out (docs/booking-engine.md → Expiry sweeper). Housekeeping: a claim already treats an
// expired seat as free. The worker runs it for every company; a hold refused by a full quota runs it for its own
// show, because an expired hold keeps its quota places until then.
const { withTransaction, withDeadlockRetry, getSequelize, QueryTypes } = require('@cbp/db');

const BATCH_SIZE = 500;

// :showId NULL = the job, under its lock and for every company; else one show of the transaction's company.
// READPAST skips a hold that a confirm or release has locked, whole. Never on ShowSeat: skipping one seat of a
// hold would leave it held by nobody.
const EXPIRE_HOLDS_SQL = `
DECLARE @r INT = 0, @n INT = 0, @showId INT = :showId, @tenantId INT = :tenantId;
IF @showId IS NULL
  EXEC @r = sp_getapplock @Resource = 'job:releaseExpiredHolds', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
IF @r >= 0
BEGIN
  DECLARE @ended TABLE (Id BIGINT NOT NULL PRIMARY KEY, TenantId INT NOT NULL, ShowId INT NOT NULL);
  UPDATE TOP (:batch) h SET Status = 'EXPIRED', EndedAtUtc = SYSUTCDATETIME()
  OUTPUT INSERTED.Id, INSERTED.TenantId, INSERTED.ShowId INTO @ended (Id, TenantId, ShowId)
    FROM dbo.SeatHold h WITH (READPAST, ROWLOCK)
   WHERE h.Status = 'ACTIVE' AND h.ExpiresAtUtc < SYSUTCDATETIME()
     AND (@showId IS NULL OR (h.TenantId = @tenantId AND h.ShowId = @showId));
  SET @n = @@ROWCOUNT;
  UPDATE q SET UsedSeats = q.UsedSeats - x.Seats
    FROM (SELECT e.TenantId, e.ShowId, hq.SalesChannelId, hq.SeatCategoryId, SUM(hq.Seats) AS Seats
            FROM @ended e JOIN dbo.SeatHoldQuota hq ON hq.TenantId = e.TenantId AND hq.HoldId = e.Id
           GROUP BY e.TenantId, e.ShowId, hq.SalesChannelId, hq.SeatCategoryId) x
    JOIN dbo.ShowOnlineQuota q WITH (ROWLOCK) ON q.TenantId = x.TenantId AND q.ShowId = x.ShowId
         AND q.SalesChannelId = x.SalesChannelId AND q.SeatCategoryId = x.SeatCategoryId
  OPTION (LOOP JOIN, MAXDOP 1);
  UPDATE ss SET Status = 'AVAILABLE', HoldId = NULL, HoldExpiresAtUtc = NULL, UpdatedAtUtc = SYSUTCDATETIME()
    FROM @ended e
    JOIN dbo.SeatHoldSeat x ON x.TenantId = e.TenantId AND x.HoldId = e.Id
    JOIN dbo.ShowSeat ss WITH (ROWLOCK, FORCESEEK (PK_ShowSeat (ShowId, SeatId))) ON ss.ShowId = e.ShowId AND ss.SeatId = x.SeatId
   WHERE ss.TenantId = e.TenantId AND ss.HoldId = e.Id AND ss.Status = 'HELD'
  OPTION (LOOP JOIN, MAXDOP 1);
END
SELECT @r AS locked, @n AS expired;`;

/** For runBatches (@cbp/common/jobs) in the booking worker. */
const RELEASE_EXPIRED_HOLDS = Object.freeze({
  name: 'releaseExpiredHolds',
  counts: 'expired',
  sql: EXPIRE_HOLDS_SQL,
  values: Object.freeze({ showId: null, tenantId: null }),
  batchSize: BATCH_SIZE,
});

/** Ends the expired holds of one show in the open transaction. @returns how many */
async function endExpiredHolds(ctx, showId) {
  // NULL would mean every show.
  if (!Number.isSafeInteger(showId)) throw new Error('endExpiredHolds needs a show');
  const [row] = await getSequelize().query(EXPIRE_HOLDS_SQL, {
    replacements: { showId, tenantId: ctx.tenantId, batch: BATCH_SIZE },
    type: QueryTypes.SELECT,
  });
  return row.expired;
}

/** The same in its own short transaction. */
const expireShowHolds = (ctx, showId) =>
  withDeadlockRetry(() => withTransaction(ctx, () => endExpiredHolds(ctx, showId)));

module.exports = { RELEASE_EXPIRED_HOLDS, endExpiredHolds, expireShowHolds };
