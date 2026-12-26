'use strict';
// A booking as its buyer sees it: the ticket.
const { withTransaction } = require('@cbp/db');
const { NotFoundError } = require('@cbp/common/errors');
const { isoOrNull } = require('@cbp/common/time');
const { rows } = require('./query');
const { ownerOf, mayUseCinema } = require('./seller');
const { seatView, amountsView } = require('./holdView');

const FIND_BOOKING_SQL = `SELECT b.Id, b.PublicId, b.BookingCode, b.Status, b.TotalPaise, b.DiscountPaise, vc.Code AS VoucherCode, b.ConfirmedAtUtc, b.CancelledAtUtc, b.SellerLegalName,
       b.SellerGstin, b.ShowId, sh.CinemaId, ISNULL(ci.DisplayName, ci.Name) AS Cinema, tz.TimeZoneCode AS TimeZone, sc.Name AS Screen,
       mv.Title, l.Name AS Language, f.Name AS Format, cr.Code AS CensorRating, sh.StartsAtUtc
  FROM dbo.Booking b
  JOIN dbo.Show sh ON sh.TenantId = b.TenantId AND sh.Id = b.ShowId
  JOIN dbo.Cinema ci ON ci.TenantId = sh.TenantId AND ci.Id = sh.CinemaId
  JOIN Master.TimeZone tz ON tz.TimeZoneId = ci.TimeZoneId
  JOIN dbo.Screen sc ON sc.TenantId = sh.TenantId AND sc.Id = sh.ScreenId
  JOIN dbo.Movie mv ON mv.TenantId = sh.TenantId AND mv.Id = sh.MovieId
  JOIN dbo.Language l ON l.Id = sh.LanguageId
  JOIN dbo.MovieFormat f ON f.Id = sh.MovieFormatId
  JOIN dbo.CensorRating cr ON cr.Id = sh.CensorRatingId
  JOIN dbo.SeatHold h ON h.TenantId = b.TenantId AND h.Id = b.HoldId
  LEFT JOIN dbo.VoucherCode vc ON vc.TenantId = h.TenantId AND vc.VoucherId = h.VoucherId AND vc.Id = h.VoucherCodeId
 WHERE b.TenantId = $tenantId AND b.PublicId = TRY_CAST($bookingPublicId AS UNIQUEIDENTIFIER)
   AND (b.PartnerId = $partnerId OR b.GuestSessionId = $guestSessionId);`;

const BOOKING_SEATS_SQL = `SELECT x.*, c.Name AS Category
  FROM dbo.BookingSeat x
  JOIN dbo.SeatCategory c ON c.TenantId = x.TenantId AND c.Id = x.SeatCategoryId
 WHERE x.TenantId = $tenantId AND x.BookingId = $bookingId
 ORDER BY x.SeatId;`;

/** @param {{ qrOf: (tenantId: number, code: string) => string }} tickets */
const createBookingView = (tickets) => ({
  /** The seller's own booking; anybody else's is 404. */
  getBooking: (ctx, seller, bookingPublicId) =>
    withTransaction(ctx, async () => {
      const { tenantId } = ctx;
      const [b] = await rows(FIND_BOOKING_SQL, { tenantId, bookingPublicId, ...ownerOf(seller) });
      if (!b || !mayUseCinema(ctx, seller, b.CinemaId)) throw new NotFoundError('Booking not found.');
      const seats = await rows(BOOKING_SEATS_SQL, { tenantId, bookingId: b.Id });
      return {
        id: b.PublicId,
        bookingCode: b.BookingCode,
        qr: tickets.qrOf(tenantId, b.BookingCode),
        status: b.Status,
        confirmedAtUtc: isoOrNull(b.ConfirmedAtUtc),
        cancelledAtUtc: isoOrNull(b.CancelledAtUtc),
        ...amountsView(b),
        show: {
          id: b.ShowId,
          movie: b.Title,
          language: b.Language,
          format: b.Format,
          censorRating: b.CensorRating,
          cinema: b.Cinema,
          screen: b.Screen,
          startsAtUtc: isoOrNull(b.StartsAtUtc),
          timeZone: b.TimeZone,
        },
        seller: { legalName: b.SellerLegalName, gstin: b.SellerGstin },
        seats: seats.map(seatView),
      };
    }),
});

module.exports = { createBookingView };
