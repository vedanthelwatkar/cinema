'use strict';
// Bookings, refunds and payments for staff (docs/backoffice.md → Bookings and refunds, D141). Staff of some cinemas see
// only what belongs to a show there; anything else is 404 or left out. Mobile and email are whole for those who may
// edit the module and shortened for those who only read it, as in the masters (N9).
const { withTransaction, withDeadlockRetry, getSequelize, QueryTypes } = require('@cbp/db');
const { NotFoundError } = require('@cbp/common/errors');
const { MODULES, ACTIONS } = require('@cbp/common/constants');
const { holds } = require('@cbp/common/auth/middleware');
const { audit } = require('@cbp/common/audit');
const { pageResult } = require('@cbp/common/pagination');
const { isoOrNull } = require('@cbp/common/time');
const { retryRefund, settleRefundOutside } = require('@cbp/booking-core');
const { maskTail, maskEmail } = require('./mask');

// Every list answers one row at least, so a page past the end still has the total. The page is chosen first and the
// names are joined to its rows only. RECOMPILE: the filters that are given decide the index.
const SEARCH_SQL = `WITH m AS (
  SELECT b.Id
    FROM dbo.Booking b
    JOIN dbo.Show sh ON sh.TenantId = b.TenantId AND sh.Id = b.ShowId
   WHERE b.TenantId = $tenantId
     AND ($mobile IS NULL OR b.CustomerMobile = CAST($mobile AS VARCHAR(20)))
     AND ($bookingCode IS NULL OR b.BookingCode = CAST($bookingCode AS VARCHAR(10)))
     AND ($showId IS NULL OR b.ShowId = $showId)
     AND ($status IS NULL OR b.Status = CAST($status AS VARCHAR(10)))
     AND ($cinemaIds IS NULL OR EXISTS (SELECT 1 FROM OPENJSON($cinemaIds) WITH (Id INT '$') x WHERE x.Id = sh.CinemaId)))
SELECT t.Total, b.PublicId, b.BookingCode, b.Status, b.SeatCount, b.TotalPaise, b.DiscountPaise, b.ConfirmedAtUtc, b.CustomerName, b.CustomerMobile, b.CustomerEmail,
       ch.SalesChannelName AS Channel, pa.Name AS Partner, sh.Id AS ShowId, sh.CinemaId, ISNULL(ci.DisplayName, ci.Name) AS Cinema, tz.TimeZoneCode AS TimeZone,
       sc.Name AS Screen, mv.Title, sh.StartsAtUtc
  FROM (SELECT COUNT(*) AS Total FROM m) t
  LEFT JOIN (SELECT Id FROM m ORDER BY Id DESC OFFSET $skip ROWS FETCH NEXT $take ROWS ONLY) p ON 1 = 1
  LEFT JOIN dbo.Booking b ON b.TenantId = $tenantId AND b.Id = p.Id
  LEFT JOIN Master.SalesChannel ch ON ch.TenantId = b.TenantId AND ch.SalesChannelId = b.SalesChannelId
  LEFT JOIN dbo.Partner pa ON pa.TenantId = b.TenantId AND pa.Id = b.PartnerId
  LEFT JOIN dbo.Show sh ON sh.TenantId = b.TenantId AND sh.Id = b.ShowId
  LEFT JOIN dbo.Cinema ci ON ci.TenantId = sh.TenantId AND ci.Id = sh.CinemaId
  LEFT JOIN Master.TimeZone tz ON tz.TimeZoneId = ci.TimeZoneId
  LEFT JOIN dbo.Screen sc ON sc.TenantId = sh.TenantId AND sc.Id = sh.ScreenId
  LEFT JOIN dbo.Movie mv ON mv.TenantId = sh.TenantId AND mv.Id = sh.MovieId
 ORDER BY p.Id DESC
OPTION (RECOMPILE);`;

const BOOKING_SQL = `SELECT b.Id, b.HoldId, b.PublicId, b.BookingCode, b.Status, b.SeatCount, b.TotalPaise, b.DiscountPaise, vc.Code AS VoucherCode, b.ConfirmedAtUtc, b.CheckedInAtUtc, b.CancelledAtUtc,
       b.CancelReason, b.PartnerRef, b.SellerLegalName, b.SellerGstin, b.CustomerName, b.CustomerMobile, b.CustomerEmail,
       ch.SalesChannelName AS Channel, pa.Name AS Partner, sh.Id AS ShowId, sh.CinemaId, ISNULL(ci.DisplayName, ci.Name) AS Cinema, tz.TimeZoneCode AS TimeZone,
       sc.Name AS Screen, mv.Title, sh.StartsAtUtc
  FROM dbo.Booking b
  JOIN Master.SalesChannel ch ON ch.TenantId = b.TenantId AND ch.SalesChannelId = b.SalesChannelId
  LEFT JOIN dbo.Partner pa ON pa.TenantId = b.TenantId AND pa.Id = b.PartnerId
  JOIN dbo.Show sh ON sh.TenantId = b.TenantId AND sh.Id = b.ShowId
  JOIN dbo.Cinema ci ON ci.TenantId = sh.TenantId AND ci.Id = sh.CinemaId
  JOIN Master.TimeZone tz ON tz.TimeZoneId = ci.TimeZoneId
  JOIN dbo.Screen sc ON sc.TenantId = sh.TenantId AND sc.Id = sh.ScreenId
  JOIN dbo.Movie mv ON mv.TenantId = sh.TenantId AND mv.Id = sh.MovieId
  JOIN dbo.SeatHold h ON h.TenantId = b.TenantId AND h.Id = b.HoldId
  LEFT JOIN dbo.VoucherCode vc ON vc.TenantId = h.TenantId AND vc.VoucherId = h.VoucherId AND vc.Id = h.VoucherCodeId
 WHERE b.TenantId = $tenantId AND b.PublicId = TRY_CAST($id AS UNIQUEIDENTIFIER)
   AND ($cinemaIds IS NULL OR EXISTS (SELECT 1 FROM OPENJSON($cinemaIds) WITH (Id INT '$') x WHERE x.Id = sh.CinemaId));`;

const SEATS_SQL = `SELECT x.SeatId, x.SeatLabel, x.PricePaise, x.RebatePaise, x.PayablePaise, x.NetPaise, x.CgstPaise, x.SgstPaise, x.ServiceChargePaise,
       x.TmcPaise, x.CessPaise, x.LbetPaise, c.Name AS Category
  FROM dbo.BookingSeat x
  JOIN dbo.SeatCategory c ON c.TenantId = x.TenantId AND c.Id = x.SeatCategoryId
 WHERE x.TenantId = $tenantId AND x.BookingId = $bookingId
 ORDER BY x.SeatId;`;

// Every payment of the booking's hold: failed tries, the one that paid, and money that came twice with its refund.
const PAYMENTS_SQL = `SELECT p.PublicId, p.Provider, p.Status, p.Outcome, p.OutcomeReason, p.AmountPaise, p.CapturedPaise, p.CapturedCurrency, p.Method, p.Reference,
       p.GatewayOrderId, p.GatewayPaymentId, p.CreatedAtUtc, r.PublicId AS RefundId, r.Status AS RefundStatus, r.AmountPaise AS RefundPaise,
       r.SettledOutsideRef, r.CompletedAtUtc
  FROM dbo.Payment p
  LEFT JOIN dbo.Refund r ON r.TenantId = p.TenantId AND r.PaymentId = p.Id
 WHERE p.TenantId = $tenantId AND p.HoldId = $holdId
 ORDER BY p.Id;`;

// The hold has the contact details also where there is no booking. Without a status: what somebody has to look at, the
// failed ones and those the gateway keeps refusing or not answering (from the fifth failed try on, as for payments).
// These are still tried, so nobody may decide about them.
const REFUNDS_SQL = `WITH m AS (
  SELECT r.Id, r.CreatedAtUtc
    FROM dbo.Refund r
    JOIN dbo.Payment p ON p.TenantId = r.TenantId AND p.Id = r.PaymentId
    JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId
    JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
   WHERE r.TenantId = $tenantId AND (r.Status = CAST($status AS VARCHAR(15))
       OR ($status IS NULL AND (r.Status = 'FAILED' OR (r.Status IN ('PENDING', 'SENT') AND r.FailedTries >= 5))))
     AND ($cinemaIds IS NULL OR EXISTS (SELECT 1 FROM OPENJSON($cinemaIds) WITH (Id INT '$') x WHERE x.Id = sh.CinemaId)))
SELECT t.Total, r.PublicId, r.Status, r.Attempt, r.AmountPaise, r.FailedTries, r.SettledOutsideRef, r.CreatedAtUtc, r.UpdatedAtUtc, r.CompletedAtUtc,
       pm.OutcomeReason, pm.CapturedCurrency, pm.Method, pm.GatewayOrderId, pm.GatewayPaymentId, CASE WHEN a.Environment = $environment THEN 1 ELSE 0 END AS IsOurs,
       h.CustomerName, h.CustomerMobile, h.CustomerEmail, b.PublicId AS BookingId, b.BookingCode,
       sh.Id AS ShowId, sh.CinemaId, ISNULL(ci.DisplayName, ci.Name) AS Cinema, tz.TimeZoneCode AS TimeZone, sc.Name AS Screen, mv.Title, sh.StartsAtUtc
  FROM (SELECT COUNT(*) AS Total FROM m) t
  LEFT JOIN (SELECT Id, CreatedAtUtc FROM m ORDER BY CreatedAtUtc DESC, Id DESC OFFSET $skip ROWS FETCH NEXT $take ROWS ONLY) p ON 1 = 1
  LEFT JOIN dbo.Refund r ON r.TenantId = $tenantId AND r.Id = p.Id
  LEFT JOIN dbo.Payment pm ON pm.TenantId = r.TenantId AND pm.Id = r.PaymentId
  LEFT JOIN dbo.PaymentGatewayConfig a ON a.TenantId = pm.TenantId AND a.Id = pm.PaymentGatewayConfigId
  LEFT JOIN dbo.SeatHold h ON h.TenantId = pm.TenantId AND h.Id = pm.HoldId
  LEFT JOIN dbo.Booking b ON b.TenantId = h.TenantId AND b.HoldId = h.Id
  LEFT JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
  LEFT JOIN dbo.Cinema ci ON ci.TenantId = sh.TenantId AND ci.Id = sh.CinemaId
  LEFT JOIN Master.TimeZone tz ON tz.TimeZoneId = ci.TimeZoneId
  LEFT JOIN dbo.Screen sc ON sc.TenantId = sh.TenantId AND sc.Id = sh.ScreenId
  LEFT JOIN dbo.Movie mv ON mv.TenantId = sh.TenantId AND mv.Id = sh.MovieId
 ORDER BY p.CreatedAtUtc DESC, p.Id DESC
OPTION (RECOMPILE);`;

// From the fifth failed try on (LOUD_AFTER_TRIES in booking-core), while somebody still asks about it. The 5 is written
// out: only then can the filtered index IX_Payment_TenantId_Attention be used.
const ATTENTION_SQL = `WITH m AS (
  SELECT p.Id, p.CreatedAtUtc
    FROM dbo.Payment p
    JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId
    JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
   WHERE p.TenantId = $tenantId AND p.NextCheckAtUtc IS NOT NULL AND p.FailedTries >= 5
     AND ($cinemaIds IS NULL OR EXISTS (SELECT 1 FROM OPENJSON($cinemaIds) WITH (Id INT '$') x WHERE x.Id = sh.CinemaId)))
SELECT t.Total, pm.PublicId, pm.Status, pm.Outcome, pm.AmountPaise, pm.CapturedPaise, pm.CapturedCurrency, pm.CaptureSeenAtUtc, pm.FailedTries,
       pm.GatewayOrderId, pm.GatewayPaymentId, pm.CreatedAtUtc, pm.NextCheckAtUtc,
       h.CustomerName, h.CustomerMobile, h.CustomerEmail, b.PublicId AS BookingId, b.BookingCode,
       sh.Id AS ShowId, sh.CinemaId, ISNULL(ci.DisplayName, ci.Name) AS Cinema, tz.TimeZoneCode AS TimeZone, sc.Name AS Screen, mv.Title, sh.StartsAtUtc
  FROM (SELECT COUNT(*) AS Total FROM m) t
  LEFT JOIN (SELECT Id, CreatedAtUtc FROM m ORDER BY CreatedAtUtc DESC, Id DESC OFFSET $skip ROWS FETCH NEXT $take ROWS ONLY) p ON 1 = 1
  LEFT JOIN dbo.Payment pm ON pm.TenantId = $tenantId AND pm.Id = p.Id
  LEFT JOIN dbo.SeatHold h ON h.TenantId = pm.TenantId AND h.Id = pm.HoldId
  LEFT JOIN dbo.Booking b ON b.TenantId = h.TenantId AND b.HoldId = h.Id
  LEFT JOIN dbo.Show sh ON sh.TenantId = h.TenantId AND sh.Id = h.ShowId
  LEFT JOIN dbo.Cinema ci ON ci.TenantId = sh.TenantId AND ci.Id = sh.CinemaId
  LEFT JOIN Master.TimeZone tz ON tz.TimeZoneId = ci.TimeZoneId
  LEFT JOIN dbo.Screen sc ON sc.TenantId = sh.TenantId AND sc.Id = sh.ScreenId
  LEFT JOIN dbo.Movie mv ON mv.TenantId = sh.TenantId AND mv.Id = sh.MovieId
 ORDER BY p.CreatedAtUtc DESC, p.Id DESC;`;

const REFUND_ENTITY = 'refund';

const read = (sql, bind) => getSequelize().query(sql, { bind, type: QueryTypes.SELECT });
/** null = every cinema; an empty list = none. */
const scopeOf = (ctx) => (ctx.cinemaIds === null ? null : JSON.stringify(ctx.cinemaIds ?? []));
const paise = (v) => (v === null || v === undefined ? null : Number(v));

const showOf = (r) => ({
  id: r.ShowId,
  movie: r.Title,
  cinemaId: r.CinemaId,
  cinema: r.Cinema,
  screen: r.Screen,
  startsAtUtc: isoOrNull(r.StartsAtUtc),
  timeZone: r.TimeZone,
});

/** @param {boolean} whole whether the caller may see mobile and email whole */
const customerOf = (r, whole) => ({
  name: r.CustomerName,
  mobile: whole ? r.CustomerMobile : maskTail(r.CustomerMobile),
  email: whole ? r.CustomerEmail : maskEmail(r.CustomerEmail),
});

/** Money of another currency than ours has no amount in rupees to show: it is told as text. */
const capturedOf = (r) => ({
  capturedPaise: paise(r.CapturedPaise),
  capturedCurrency: r.CapturedCurrency,
});

const bookingRow = (r, whole) => ({
  id: r.PublicId,
  bookingCode: r.BookingCode,
  status: r.Status,
  seatCount: r.SeatCount,
  totalPaise: paise(r.TotalPaise),
  discountPaise: paise(r.DiscountPaise),
  confirmedAtUtc: isoOrNull(r.ConfirmedAtUtc),
  channel: r.Channel,
  partner: r.Partner,
  customer: customerOf(r, whole),
  show: showOf(r),
});

const seatOf = (s) => ({
  seatId: Number(s.SeatId),
  label: s.SeatLabel,
  category: s.Category,
  pricePaise: paise(s.PricePaise),
  rebatePaise: paise(s.RebatePaise),
  payablePaise: paise(s.PayablePaise),
  breakup: {
    netPaise: paise(s.NetPaise),
    cgstPaise: paise(s.CgstPaise),
    sgstPaise: paise(s.SgstPaise),
    serviceChargePaise: paise(s.ServiceChargePaise),
    tmcPaise: paise(s.TmcPaise),
    cessPaise: paise(s.CessPaise),
    lbetPaise: paise(s.LbetPaise),
  },
});

const paymentOf = (p) => ({
  id: p.PublicId,
  provider: p.Provider,
  status: p.Status,
  outcome: p.Outcome,
  reason: p.OutcomeReason,
  amountPaise: paise(p.AmountPaise),
  ...capturedOf(p),
  method: p.Method,
  reference: p.Reference,
  gatewayOrderId: p.GatewayOrderId,
  gatewayPaymentId: p.GatewayPaymentId,
  createdAtUtc: isoOrNull(p.CreatedAtUtc),
  refund: p.RefundId
    ? {
        id: p.RefundId,
        status: p.RefundStatus,
        amountPaise: paise(p.RefundPaise),
        settledOutsideRef: p.SettledOutsideRef,
        completedAtUtc: isoOrNull(p.CompletedAtUtc),
      }
    : null,
});

const bookingLink = (r) => (r.BookingId ? { id: r.BookingId, bookingCode: r.BookingCode } : null);

const refundRow = (r, whole) => ({
  id: r.PublicId,
  status: r.Status,
  attempt: r.Attempt,
  amountPaise: paise(r.AmountPaise),
  currency: r.CapturedCurrency,
  reason: r.OutcomeReason,
  failedTries: r.FailedTries,
  canRetry: r.Status === 'FAILED' && r.IsOurs === 1,
  settledOutsideRef: r.SettledOutsideRef,
  method: r.Method,
  gatewayOrderId: r.GatewayOrderId,
  gatewayPaymentId: r.GatewayPaymentId,
  createdAtUtc: isoOrNull(r.CreatedAtUtc),
  updatedAtUtc: isoOrNull(r.UpdatedAtUtc),
  completedAtUtc: isoOrNull(r.CompletedAtUtc),
  booking: bookingLink(r),
  customer: customerOf(r, whole),
  show: showOf(r),
});

const attentionRow = (r, whole) => ({
  id: r.PublicId,
  status: r.Status,
  outcome: r.Outcome,
  isMoneySeen: r.CaptureSeenAtUtc !== null,
  amountPaise: paise(r.AmountPaise),
  ...capturedOf(r),
  failedTries: r.FailedTries,
  gatewayOrderId: r.GatewayOrderId,
  gatewayPaymentId: r.GatewayPaymentId,
  createdAtUtc: isoOrNull(r.CreatedAtUtc),
  nextCheckAtUtc: isoOrNull(r.NextCheckAtUtc),
  booking: bookingLink(r),
  customer: customerOf(r, whole),
  show: showOf(r),
});

/** One page of a statement above. */
function listOf(ctx, sql, query, bind, module, toRow) {
  const whole = holds(ctx, module, ACTIONS.edit);
  return withTransaction(ctx, async () => {
    const found = await read(sql, {
      tenantId: ctx.tenantId,
      cinemaIds: scopeOf(ctx),
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
      ...bind,
    });
    const items = found.filter((r) => r.PublicId).map((r) => toRow(r, whole));
    return pageResult(items, Number(found[0].Total), query);
  });
}

/** @param {{ env: object }} deps validated config: PAYMENT_ENVIRONMENT */
function createBookings({ env }) {
  const environment = env.PAYMENT_ENVIRONMENT;

  return {
    searchBookings: (ctx, query) => {
      const { mobile = null, bookingCode = null, showId = null, status = null } = query;
      const bind = { mobile, bookingCode, showId, status };
      return listOf(ctx, SEARCH_SQL, query, bind, MODULES.Bookings, bookingRow);
    },

    getBooking: (ctx, id) =>
      withTransaction(ctx, async () => {
        const { tenantId } = ctx;
        const [b] = await read(BOOKING_SQL, { tenantId, id, cinemaIds: scopeOf(ctx) });
        if (!b) throw new NotFoundError('Booking not found.');
        const seats = await read(SEATS_SQL, { tenantId, bookingId: b.Id });
        const payments = await read(PAYMENTS_SQL, { tenantId, holdId: b.HoldId });
        return {
          ...bookingRow(b, holds(ctx, MODULES.Bookings, ACTIONS.edit)),
          voucherCode: b.VoucherCode,
          partnerRef: b.PartnerRef,
          checkedInAtUtc: isoOrNull(b.CheckedInAtUtc),
          cancelledAtUtc: isoOrNull(b.CancelledAtUtc),
          cancelReason: b.CancelReason,
          seller: { legalName: b.SellerLegalName, gstin: b.SellerGstin },
          seats: seats.map(seatOf),
          payments: payments.map(paymentOf),
        };
      }),

    listRefunds: (ctx, query) =>
      listOf(
        ctx,
        REFUNDS_SQL,
        query,
        { status: query.status ?? null, environment },
        MODULES.Refunds,
        refundRow,
      ),

    listPaymentsNeedingAttention: (ctx, query) =>
      listOf(ctx, ATTENTION_SQL, query, {}, MODULES.Refunds, attentionRow),

    /** @param {(fn: () => Promise<object>) => Promise<any>} answer opens the transaction and stores the answer in it */
    retryRefund: (ctx, id, { attempt }, answer) =>
      withDeadlockRetry(() =>
        answer(async () => {
          const after = await retryRefund(ctx, id, { attempt, environment });
          await audit(ctx, {
            action: 'REFUND_RETRIED',
            entity: REFUND_ENTITY,
            entityId: after.id,
            before: { status: 'FAILED', attempt },
            after: { status: after.status, attempt: after.attempt },
          });
          return after;
        }),
      ),

    settleRefundOutside: (ctx, id, { attempt, reference }, answer) =>
      withDeadlockRetry(() =>
        answer(async () => {
          const after = await settleRefundOutside(ctx, id, { attempt, reference });
          await audit(ctx, {
            action: 'REFUND_SETTLED_OUTSIDE',
            entity: REFUND_ENTITY,
            entityId: after.id,
            before: { status: 'FAILED', attempt },
            after: { status: after.status, attempt, reference },
          });
          return after;
        }),
      ),
  };
}

module.exports = { createBookings };
