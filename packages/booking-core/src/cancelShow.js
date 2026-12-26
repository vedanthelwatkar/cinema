'use strict';
// What cancelling a show, or taking it off sale, does to its holds and bookings (docs/booking-engine.md →
// Cancelling a show). Every function here runs in the caller's transaction, after its update of the show row:
// that update waits for every hold and confirm under way and keeps new ones out, so nothing is sold in between.
const { rows, count } = require('./query');

const SHOW_BOOKINGS_SQL = `SELECT COUNT(*) AS Total, ISNULL(SUM(CASE WHEN b.Status = 'CONFIRMED' THEN 1 ELSE 0 END), 0) AS Confirmed
  FROM dbo.Booking b WITH (READCOMMITTEDLOCK)
 WHERE b.TenantId = $tenantId AND b.ShowId = $showId;`;

// A hold that ran out before keeps that as its end.
const END_HOLDS_SQL = `UPDATE dbo.SeatHold
   SET Status = CASE WHEN ExpiresAtUtc < SYSUTCDATETIME() THEN 'EXPIRED' ELSE 'RELEASED' END, EndedAtUtc = SYSUTCDATETIME()
 WHERE TenantId = $tenantId AND ShowId = $showId AND Status = 'ACTIVE';
SELECT @@ROWCOUNT AS n;`;

// EmailDueAtUtc: the customer is told by email (messages/queue.js). Whatever cancels a booking sets it.
const CANCEL_BOOKINGS_SQL = `DECLARE @n INT;
UPDATE dbo.Booking SET Status = 'CANCELLED', CancelledAtUtc = SYSUTCDATETIME(), CancelReason = $reason, CancelledBy = $by,
       EmailDueAtUtc = SYSUTCDATETIME()
 WHERE TenantId = $tenantId AND ShowId = $showId AND Status = 'CONFIRMED';
SET @n = @@ROWCOUNT;
UPDATE dbo.BookingSeat SET Status = 'CANCELLED'
 WHERE TenantId = $tenantId AND ShowId = $showId AND Status = 'CONFIRMED';
SELECT @n AS n;`;

// Nobody holds or owns a seat any more, so the counters start at 0 instead of being worked back hold by hold.
const FREE_SHOW_SQL = `UPDATE dbo.ShowOnlineQuota SET UsedSeats = 0
 WHERE TenantId = $tenantId AND ShowId = $showId AND UsedSeats <> 0;
UPDATE dbo.ShowSeat SET Status = 'AVAILABLE', HoldId = NULL, HoldExpiresAtUtc = NULL, BookingId = NULL, UpdatedAtUtc = SYSUTCDATETIME()
 WHERE TenantId = $tenantId AND ShowId = $showId AND Status IN ('HELD', 'BOOKED');
SELECT @@ROWCOUNT AS n;`;

/** How many bookings a show has: of any status, and confirmed ones. Never asked of ShowSeat, which forgets. */
async function countBookings(ctx, showId) {
  const [row] = await rows(SHOW_BOOKINGS_SQL, { tenantId: ctx.tenantId, showId });
  return { total: row.Total, confirmed: row.Confirmed };
}

/**
 * Ends the holds of a cancelled show, cancels its bookings and frees every seat. It creates no refunds:
 * customers get their money at the box office (D107).
 * @param {{ by: string, reason: string }} who e.g. 'staff:12'
 * @returns {Promise<{ holds: number, bookings: number, seats: number }>} how many it ended, cancelled and freed
 */
async function endShowSales(ctx, showId, { by, reason }) {
  const at = { tenantId: ctx.tenantId, showId };
  // The lock order of every booking transaction: holds, bookings, quotas, seats.
  const holds = await count(END_HOLDS_SQL, at);
  const bookings = await count(CANCEL_BOOKINGS_SQL, { ...at, by, reason });
  return { holds, bookings, seats: await count(FREE_SHOW_SQL, at) };
}

module.exports = { countBookings, endShowSales };
