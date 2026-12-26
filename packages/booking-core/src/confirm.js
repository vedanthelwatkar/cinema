'use strict';
// A hold becomes a booking (docs/booking-engine.md → Confirm): everything in one transaction, or nothing. Like the
// claim, nothing is decided from a value read earlier; a row count that isn't the expected one rolls everything back.
const { withTransaction, withDeadlockRetry, currentTransaction, UniqueConstraintError } = require('@cbp/db');
const { ConflictError, CODES } = require('@cbp/common/errors');
const { logger } = require('@cbp/common/logger');
const { SHOW_STATUS, HOLD_STATUS } = require('@cbp/common/constants');
const { rows, count } = require('./query');
const { lockShow } = require('./showRules');
const { newBookingCode } = require('./ticket');

const OUTCOMES = Object.freeze({
  HOLD_ENDED: 'HOLD_ENDED',
  SEATS_LOST: 'SEATS_LOST',
  SHOW_CANCELLED: 'SHOW_CANCELLED',
  SHOW_OVER: 'SHOW_OVER',
});

/**
 * No booking is possible, now or later: whoever took money for it gives it back. Any other error (a deadlock, a
 * time-out, a bug) says nothing about the booking, and the confirm is simply tried again.
 */
class NoBookingError extends ConflictError {
  /** @param {keyof typeof OUTCOMES} outcome */
  constructor(outcome) {
    const overOrGone = outcome === OUTCOMES.SHOW_CANCELLED || outcome === OUTCOMES.SHOW_OVER;
    super(
      overOrGone ? CODES.SHOW_NOT_OPEN : CODES.HOLD_EXPIRED,
      overOrGone ? 'This show can no longer be booked.' : 'These seats are no longer held for you.',
    );
    this.outcome = outcome;
  }
}

const FIND_HOLD_SQL = 'SELECT ShowId FROM dbo.SeatHold WHERE TenantId = $tenantId AND Id = $holdId;';

// Not by its time: a hold that ran out, but whose seats nobody took, can still become a booking.
const CONVERT_HOLD_SQL = `UPDATE dbo.SeatHold SET Status = 'CONVERTED', EndedAtUtc = SYSUTCDATETIME()
OUTPUT INSERTED.SeatCount
 WHERE TenantId = $tenantId AND Id = $holdId AND Status = 'ACTIVE';`;

const ENDED_HOLD_SQL = `SELECT h.Status, b.Id AS BookingId, b.PublicId
  FROM dbo.SeatHold h
  LEFT JOIN dbo.Booking b ON b.TenantId = h.TenantId AND b.HoldId = h.Id
 WHERE h.TenantId = $tenantId AND h.Id = $holdId;`;

// The seller as it is now: the cinema's own GSTIN, else the company's main one in the cinema's state (D144). A unique
// index allows one active main GSTIN per company and state, so the join finds one row at most.
// LOOP JOIN here and below is for the foreign keys too (claim.js).
const INSERT_BOOKING_SQL = `INSERT INTO dbo.Booking (TenantId, BookingCode, ShowId, HoldId, SalesChannelId, Side, PartnerId, GuestSessionId,
       CustomerName, CustomerMobile, CustomerEmail, SeatCount, TotalPaise, DiscountPaise, SellerLegalName, SellerGstin)
OUTPUT INSERTED.Id, INSERTED.PublicId
SELECT h.TenantId, $code, h.ShowId, h.Id, h.SalesChannelId, h.Side, h.PartnerId, h.GuestSessionId,
       h.CustomerName, h.CustomerMobile, h.CustomerEmail, h.SeatCount, h.TotalPaise, h.DiscountPaise, co.Name, ISNULL(ci.GstinOverride, g.Gstin)
  FROM dbo.SeatHold h
  JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
  JOIN dbo.Cinema ci ON ci.TenantId = sh.TenantId AND ci.Id = sh.CinemaId
  JOIN dbo.Company co ON co.TenantId = ci.TenantId AND co.Id = ci.CompanyId
  LEFT JOIN dbo.CompanyGst g ON g.TenantId = ci.TenantId AND g.CompanyId = ci.CompanyId AND g.StateId = ci.StateId AND g.IsMain = 1 AND g.IsActive = 1
 WHERE h.TenantId = $tenantId AND h.Id = $holdId
OPTION (LOOP JOIN, MAXDOP 1);`;

const BOOK_SEATS_SQL = `UPDATE ss SET Status = 'BOOKED', BookingId = $bookingId, HoldId = NULL, HoldExpiresAtUtc = NULL, UpdatedAtUtc = SYSUTCDATETIME()
  FROM dbo.SeatHoldSeat x
  JOIN dbo.ShowSeat ss WITH (ROWLOCK, FORCESEEK (PK_ShowSeat (ShowId, SeatId))) ON ss.ShowId = $showId AND ss.SeatId = x.SeatId
 WHERE x.TenantId = $tenantId AND x.HoldId = $holdId
   AND ss.TenantId = $tenantId AND ss.HoldId = $holdId AND ss.Status = 'HELD'
OPTION (LOOP JOIN, MAXDOP 1);
SELECT @@ROWCOUNT AS n;`;

// Price and tax exactly as the hold showed them.
const INSERT_SEATS_SQL = `INSERT INTO dbo.BookingSeat (TenantId, BookingId, ShowId, SeatId, SeatLabel, SeatCategoryId, PricePaise, CgstPaise, SgstPaise, ServiceChargePaise,
       TmcPaise, CessPaise, LbetPaise, NetPaise, RoundingPaise, TaxableBasePaise, RebatePaise, PayablePaise, GstStateCode, LanguageCode,
       RebateApplicable, TaxProvider, TaxedAtUtc)
SELECT TenantId, $bookingId, $showId, SeatId, SeatLabel, SeatCategoryId, PricePaise, CgstPaise, SgstPaise, ServiceChargePaise,
       TmcPaise, CessPaise, LbetPaise, NetPaise, RoundingPaise, TaxableBasePaise, RebatePaise, PayablePaise, GstStateCode, LanguageCode,
       RebateApplicable, TaxProvider, TaxedAtUtc
  FROM dbo.SeatHoldSeat
 WHERE TenantId = $tenantId AND HoldId = $holdId
OPTION (LOOP JOIN, MAXDOP 1);
SELECT @@ROWCOUNT AS n;`;

const isIndex = (err, name) => err instanceof UniqueConstraintError && err.parent?.message?.includes(name);
/** Two bookings of a company got the same ten random characters: the transaction is run once more, with others. */
const isCodeTaken = (err) => isIndex(err, 'UQ_Booking_TenantId_BookingCode');

async function insertSeats(at) {
  try {
    return await count(INSERT_SEATS_SQL, at);
  } catch (err) {
    if (!isIndex(err, 'UQ_BookingSeat_Show_Seat')) throw err;
    // ShowSeat said that the seat was ours, and it was sold. That must never happen: somebody has to look.
    logger.error('a held seat is booked already', { showId: at.showId, holdId: at.holdId });
    throw new NoBookingError(OUTCOMES.SEATS_LOST);
  }
}

const endedBy = (show) =>
  show.Status === SHOW_STATUS.CANCELLED ? OUTCOMES.SHOW_CANCELLED : OUTCOMES.HOLD_ENDED;

/** Why a hold that isn't ACTIVE gives no new booking; or the booking it became. */
async function endedHold(at, show) {
  const [hold] = await rows(ENDED_HOLD_SQL, at);
  if (hold.Status !== HOLD_STATUS.CONVERTED) throw new NoBookingError(endedBy(show));
  if (!hold.BookingId) throw new Error('a converted hold has no booking');
  return { bookingId: hold.BookingId, publicId: hold.PublicId, created: false };
}

/**
 * Turns a hold into a booking. The caller has checked that it is paid, and whose it is.
 * `created: false` = it was a booking already: the caller has to tell a repeat of the same payment from a second one.
 * May run in the caller's transaction, which must roll back whenever this throws, a NoBookingError included (some of
 * the work is done by then), and which retries deadlocks itself.
 * @param {object} ctx
 * @param {number|string} holdId the hold's internal id
 * @param {(booking: { bookingId: string, publicId: string }) => Promise<void>} [record] writes the payment, in the same
 *   transaction; when it throws there is no booking either
 * @returns {Promise<{ bookingId: string, publicId: string, created: boolean }>}
 * @throws {NoBookingError} with the `outcome` why
 */
async function confirm(ctx, holdId, record) {
  const work = () =>
    withTransaction(ctx, async () => {
      const { tenantId } = ctx;
      const [found] = await rows(FIND_HOLD_SQL, { tenantId, holdId });
      if (!found) throw new Error('confirm needs a hold of this company');
      const at = { tenantId, showId: found.ShowId, holdId };
      const show = await lockShow(ctx, at.showId);
      const [hold] = await rows(CONVERT_HOLD_SQL, { tenantId, holdId });
      if (!hold) return endedHold({ tenantId, holdId }, show);
      // CLOSED too: the seats were held before the sale ended.
      if (show.Status !== SHOW_STATUS.OPEN && show.Status !== SHOW_STATUS.CLOSED)
        throw new NoBookingError(endedBy(show));
      if (show.EndsAtUtc <= show.NowUtc) throw new NoBookingError(OUTCOMES.SHOW_OVER);

      const [booking] = await rows(INSERT_BOOKING_SQL, { tenantId, holdId, code: newBookingCode() });
      at.bookingId = booking.Id;
      // Fewer: the hold had run out and somebody else took a seat.
      if ((await count(BOOK_SEATS_SQL, at)) !== hold.SeatCount) throw new NoBookingError(OUTCOMES.SEATS_LOST);
      if ((await insertSeats(at)) !== hold.SeatCount) throw new Error('a hold has other seats than it says');
      const made = { bookingId: booking.Id, publicId: booking.PublicId };
      await record?.(made);
      return { ...made, created: true };
    });
  if (currentTransaction()) return work();
  try {
    return await withDeadlockRetry(work);
  } catch (err) {
    if (!isCodeTaken(err)) throw err;
    return withDeadlockRetry(work);
  }
}

module.exports = { confirm, isCodeTaken, NoBookingError, OUTCOMES };
