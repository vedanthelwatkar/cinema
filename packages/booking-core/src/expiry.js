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
  -- Two statements, not one with "@showId IS NULL OR": each has its own index to seek.
  IF @showId IS NULL
    UPDATE TOP (:batch) h SET Status = 'EXPIRED', EndedAtUtc = SYSUTCDATETIME()
    OUTPUT INSERTED.Id, INSERTED.TenantId, INSERTED.ShowId INTO @ended (Id, TenantId, ShowId)
      FROM dbo.SeatHold h WITH (READPAST, ROWLOCK)
     WHERE h.Status = 'ACTIVE' AND h.ExpiresAtUtc < SYSUTCDATETIME();
  ELSE
    UPDATE TOP (:batch) h SET Status = 'EXPIRED', EndedAtUtc = SYSUTCDATETIME()
    OUTPUT INSERTED.Id, INSERTED.TenantId, INSERTED.ShowId INTO @ended (Id, TenantId, ShowId)
      FROM dbo.SeatHold h WITH (READPAST, ROWLOCK)
     WHERE h.TenantId = @tenantId AND h.ShowId = @showId AND h.Status = 'ACTIVE' AND h.ExpiresAtUtc < SYSUTCDATETIME();
  SELECT @n = COUNT(*) FROM @ended;
  -- Quota rows and then seats, each in the order a claim locks them, whatever order the holds were made in.
  DECLARE @places TABLE (TenantId INT NOT NULL, ShowId INT NOT NULL, SeatCategoryId INT NOT NULL, SalesChannelId INT NOT NULL,
    Seats INT NOT NULL, PRIMARY KEY (TenantId, ShowId, SeatCategoryId, SalesChannelId));
  INSERT INTO @places (TenantId, ShowId, SeatCategoryId, SalesChannelId, Seats)
  SELECT e.TenantId, e.ShowId, hq.SeatCategoryId, hq.SalesChannelId, SUM(hq.Seats)
    FROM @ended e JOIN dbo.SeatHoldQuota hq ON hq.TenantId = e.TenantId AND hq.HoldId = e.Id
   GROUP BY e.TenantId, e.ShowId, hq.SeatCategoryId, hq.SalesChannelId
  OPTION (LOOP JOIN, MAXDOP 1);
  UPDATE q SET UsedSeats = q.UsedSeats - x.Seats
    FROM @places x
    JOIN dbo.ShowOnlineQuota q WITH (ROWLOCK) ON q.TenantId = x.TenantId AND q.ShowId = x.ShowId
         AND q.SalesChannelId = x.SalesChannelId AND q.SeatCategoryId = x.SeatCategoryId
  OPTION (LOOP JOIN, FORCE ORDER, MAXDOP 1);
  -- HoldId is in the key: a seat can be in a hold that ran out and in the next one that ran out too.
  DECLARE @seats TABLE (ShowId INT NOT NULL, SeatId BIGINT NOT NULL, HoldId BIGINT NOT NULL, TenantId INT NOT NULL,
    PRIMARY KEY (ShowId, SeatId, HoldId));
  INSERT INTO @seats (ShowId, SeatId, HoldId, TenantId)
  SELECT e.ShowId, x.SeatId, e.Id, e.TenantId
    FROM @ended e JOIN dbo.SeatHoldSeat x ON x.TenantId = e.TenantId AND x.HoldId = e.Id
  OPTION (LOOP JOIN, MAXDOP 1);
  UPDATE ss SET Status = 'AVAILABLE', HoldId = NULL, HoldExpiresAtUtc = NULL, UpdatedAtUtc = SYSUTCDATETIME()
    FROM @seats x
    JOIN dbo.ShowSeat ss WITH (ROWLOCK, FORCESEEK (PK_ShowSeat (ShowId, SeatId))) ON ss.ShowId = x.ShowId AND ss.SeatId = x.SeatId
   WHERE ss.TenantId = x.TenantId AND ss.HoldId = x.HoldId AND ss.Status = 'HELD'
  OPTION (LOOP JOIN, FORCE ORDER, MAXDOP 1);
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

/** One batch for one show, in the open transaction. @returns how many holds ended */
async function endBatch(ctx, showId) {
  // NULL would mean every show.
  if (!Number.isSafeInteger(showId)) throw new Error('endExpiredHolds needs a show');
  const [row] = await getSequelize().query(EXPIRE_HOLDS_SQL, {
    replacements: { showId, tenantId: ctx.tenantId, batch: BATCH_SIZE },
    type: QueryTypes.SELECT,
  });
  return row.expired;
}

/** Batches until one is not full: a show can have more expired holds than fit in one (D122). */
async function untilDone(batch) {
  let total = 0;
  for (;;) {
    const ended = await batch();
    total += ended;
    if (ended < BATCH_SIZE) return total;
  }
}

/** Ends all expired holds of one show in the open transaction. @returns how many */
const endExpiredHolds = (ctx, showId) => untilDone(() => endBatch(ctx, showId));

/** The same with a short transaction of its own per batch. */
const expireShowHolds = (ctx, showId) =>
  untilDone(() => withDeadlockRetry(() => withTransaction(ctx, () => endBatch(ctx, showId))));

module.exports = { RELEASE_EXPIRED_HOLDS, endExpiredHolds, expireShowHolds };
