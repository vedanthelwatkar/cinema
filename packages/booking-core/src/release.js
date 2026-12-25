'use strict';
// Giving seats back before the time is up (docs/booking-engine.md → Release).
const { withTransaction, withDeadlockRetry, currentTransaction } = require('@cbp/db');
const { count } = require('./query');
const { lockShow } = require('./showRules');
const holds = require('./holdView');

// ShowSeat has no index on HoldId, so every statement starts from the hold's own seats and goes to them by key.
const FREE_SEATS_SQL = `UPDATE ss SET Status = 'AVAILABLE', HoldId = NULL, HoldExpiresAtUtc = NULL, UpdatedAtUtc = SYSUTCDATETIME()
  FROM dbo.SeatHoldSeat x
  JOIN dbo.ShowSeat ss WITH (ROWLOCK, FORCESEEK (PK_ShowSeat (ShowId, SeatId))) ON ss.ShowId = $showId AND ss.SeatId = x.SeatId
 WHERE x.TenantId = $tenantId AND x.HoldId = $holdId
   AND ss.TenantId = $tenantId AND ss.HoldId = $holdId AND ss.Status = 'HELD'
OPTION (LOOP JOIN, MAXDOP 1);
SELECT @@ROWCOUNT AS n;`;

// A hold that ran out before keeps that as its end.
const RELEASE_HOLD_SQL = `UPDATE dbo.SeatHold
   SET Status = CASE WHEN ExpiresAtUtc < SYSUTCDATETIME() THEN 'EXPIRED' ELSE 'RELEASED' END, EndedAtUtc = SYSUTCDATETIME()
 WHERE TenantId = $tenantId AND Id = $holdId AND Status = 'ACTIVE';
SELECT @@ROWCOUNT AS n;`;

// The places the hold took, by its stored number: never the number of seats that happen to be freed.
const RETURN_QUOTA_SQL = `UPDATE q SET UsedSeats = q.UsedSeats - x.Seats
  FROM dbo.SeatHoldQuota x
  JOIN dbo.ShowOnlineQuota q WITH (ROWLOCK) ON q.TenantId = x.TenantId AND q.ShowId = $showId
       AND q.SalesChannelId = x.SalesChannelId AND q.SeatCategoryId = x.SeatCategoryId
 WHERE x.TenantId = $tenantId AND x.HoldId = $holdId
OPTION (LOOP JOIN, FORCE ORDER, MAXDOP 1);
SELECT @@ROWCOUNT AS n;`;

/**
 * Ends a hold that is still ACTIVE, in the caller's transaction with the show locked: quota places and seats come back.
 * One that has ended already gave everything back, and is left alone.
 */
async function endHold(at) {
  if ((await count(RELEASE_HOLD_SQL, { tenantId: at.tenantId, holdId: at.holdId })) !== 1) return;
  await count(RETURN_QUOTA_SQL, at);
  await count(FREE_SEATS_SQL, at);
}

/**
 * Ends the seller's own hold and answers with it as it then is. Repeating it is harmless: a hold that has
 * already ended, or was turned into a booking, is returned untouched. May run in the caller's transaction
 * (an idempotent route); the caller then retries deadlocks itself.
 */
async function release(ctx, seller, holdPublicId) {
  const work = () =>
    withTransaction(ctx, async () => {
      const hold = await holds.findHold(ctx, seller, holdPublicId);
      await lockShow(ctx, hold.ShowId);
      await endHold({ tenantId: ctx.tenantId, showId: hold.ShowId, holdId: hold.Id });
      return holds.getHold(ctx, seller, holdPublicId);
    });
  return currentTransaction() ? work() : withDeadlockRetry(work);
}

module.exports = { release, endHold, FREE_SEATS_SQL };
