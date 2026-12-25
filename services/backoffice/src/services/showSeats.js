'use strict';
// The block state of a show's seats (booking-engine.md → Block state, D90, D97): the one place that decides
// which seat block covers a seat of a show. Opening a show, creating and releasing blocks and the house-seat
// job all call it, under the screen lock. It never touches the sale state (Status, HoldId, BookingId).
const { getSequelize, QueryTypes } = require('@cbp/db');

// A block covers a show when it is unreleased and overlaps [StartsAtUtc, EndsAtUtc); HOUSE blocks no longer
// do once the show's house seats were released. BROKEN before HOUSE before VIP, then the lowest id.
// Only OPEN shows that have not ended, and CLOSED ones that have not started: their ticket holders still come
// (D97). Past shows are history. Every statement names its screen and shows.
// RECOMPILE: planned for the values given, so that blocking one seat reads that seat, not every seat of 70 shows,
// and waits for no other buyer (one plan for "$seatIds IS NULL OR …" can't do that). Only staff run this.
const RECALCULATE_BLOCKS_SQL = `UPDATE ss
   SET SeatBlockId = c.Id, BlockReason = c.Reason, UpdatedAtUtc = SYSUTCDATETIME()
OUTPUT INSERTED.ShowId, INSERTED.SeatId, INSERTED.BookingId, INSERTED.SeatBlockId,
       INSERTED.Status, CASE WHEN sh.HouseSeatsReleasedAtUtc IS NULL THEN 0 ELSE 1 END AS HouseSeatsReleased
  FROM dbo.Show sh
  JOIN dbo.ShowSeat ss ON ss.TenantId = sh.TenantId AND ss.ShowId = sh.Id
 OUTER APPLY (
   SELECT TOP 1 b.Id, b.Reason FROM dbo.SeatBlock b
    WHERE b.TenantId = ss.TenantId AND b.ScreenId = sh.ScreenId AND b.SeatId = ss.SeatId AND b.ReleasedAtUtc IS NULL
      AND b.FromUtc < sh.EndsAtUtc AND (b.ToUtc IS NULL OR b.ToUtc > sh.StartsAtUtc)
      AND (b.Reason <> 'HOUSE' OR sh.HouseSeatsReleasedAtUtc IS NULL)
    ORDER BY CASE b.Reason WHEN 'BROKEN' THEN 0 WHEN 'HOUSE' THEN 1 ELSE 2 END, b.Id) AS c
 WHERE sh.TenantId = $tenantId AND sh.ScreenId = $screenId AND sh.EndsAtUtc > SYSUTCDATETIME()
   AND (sh.Status = 'OPEN' OR (sh.Status = 'CLOSED' AND sh.StartsAtUtc > SYSUTCDATETIME()))
   AND ($showId IS NULL OR sh.Id = $showId)
   AND ($fromUtc IS NULL OR sh.EndsAtUtc > $fromUtc) AND ($toUtc IS NULL OR sh.StartsAtUtc < $toUtc)
   AND ($seatIds IS NULL OR ss.SeatId IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON($seatIds)))
   AND ($touchAll = 1 OR ISNULL(ss.SeatBlockId, 0) <> ISNULL(c.Id, 0))
OPTION (RECOMPILE);`;

/**
 * Store the block that now covers each seat, or none.
 * @param {object} ctx
 * @param {number} screenId the caller holds its lock
 * @param {{ showId?: number, seatIds?: number[], fromUtc?: Date, toUtc?: Date|null, touchAll?: boolean }} only
 *   which seats to look at: one show, some seats, the shows overlapping [fromUtc, toUtc). touchAll writes and
 *   returns the unchanged ones too: a new block must see a booked seat that another block already covered.
 * @returns {Promise<{ ShowId: number, SeatId: number|string, Status: string, BookingId: number|null, SeatBlockId: number|null, HouseSeatsReleased: 0|1 }[]>}
 *   the rows written, with the sale state they have at that moment (a hold that ran out is still HELD: its
 *   payment may yet be confirmed)
 */
const recalculateBlocks = (ctx, screenId, { showId, seatIds, fromUtc, toUtc, touchAll = false }) =>
  getSequelize().query(RECALCULATE_BLOCKS_SQL, {
    bind: {
      tenantId: ctx.tenantId,
      screenId,
      showId: showId ?? null,
      seatIds: seatIds ? JSON.stringify(seatIds) : null,
      fromUtc: fromUtc ?? null,
      toUtc: toUtc ?? null,
      touchAll: touchAll ? 1 : 0,
    },
    type: QueryTypes.SELECT,
  });

module.exports = { recalculateBlocks, RECALCULATE_BLOCKS_SQL };
