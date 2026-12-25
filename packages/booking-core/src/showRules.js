'use strict';
// What decides whether a show can be sold right now, on this channel and side (docs/booking-engine.md → Hold,
// step 0). The claim asks it with the show locked; quotes and reads ask it without, for a quick answer.
const { ConflictError, CODES } = require('@cbp/common/errors');
const { SHOW_STATUS, SALE_SIDES, CHANNEL_TYPES } = require('@cbp/common/constants');
const { maySellFilm, sellsTickets } = require('@cbp/common/salesChannels');
const { rows } = require('./query');

const MINUTE_MS = 60 * 1000;

// Status is read on purpose: it isn't in the (TenantId, Id) index, so the row itself gets the lock that
// staff changes wait for (D93). HOLDLOCK keeps it until the commit.
const LOCK_SHOW_SQL = `SELECT sh.Id, sh.CinemaId, sh.MovieId, sh.Status, sh.StartsAtUtc, sh.EndsAtUtc, sh.OpenedAtUtc,
       sh.BookingOpensAtUtc, sh.BookingClosesMinutes, SYSUTCDATETIME() AS NowUtc
  FROM dbo.Show sh WITH (HOLDLOCK, ROWLOCK)
 WHERE sh.TenantId = $tenantId AND sh.Id = $showId;`;

const CHANNEL_SQL = `SELECT c.IsActive, c.ChannelType, c.AllowedModules, ISNULL(sc.IsOpen, 0) AS IsOpen,
       CASE WHEN EXISTS (SELECT 1 FROM dbo.MovieSalesChannel mc
         WHERE mc.TenantId = c.TenantId AND mc.MovieId = $movieId AND mc.SalesChannelId = c.SalesChannelId AND mc.IsAllowed = 0)
         THEN 1 ELSE 0 END AS FilmRefused
  FROM Master.SalesChannel c
  LEFT JOIN dbo.ShowSalesChannel sc ON sc.TenantId = c.TenantId AND sc.ShowId = $showId AND sc.SalesChannelId = c.SalesChannelId
 WHERE c.TenantId = $tenantId AND c.SalesChannelId = $salesChannelId;`;

// Every category with seats in the show (a price can be stored for more of them): the price it sells at (with the 3D extra in a 3D show, D124; NULL while either is missing) and this channel's quota row.
const CATEGORIES_SQL = `SELECT p.SeatCategoryId, p.PricePaise + CASE WHEN f.Is3D = 1 THEN p.Price3dPaise ELSE 0 END AS PricePaise,
       q.OpensAtUtc, q.LimitSeats, q.UsedSeats,
       CASE WHEN q.OpensAtUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS NotOpenYet
  FROM dbo.Show sh
  JOIN dbo.MovieFormat f ON f.Id = sh.MovieFormatId
  JOIN dbo.ShowPrice p ON p.TenantId = sh.TenantId AND p.ShowId = sh.Id
  LEFT JOIN dbo.ShowOnlineQuota q ON q.TenantId = sh.TenantId AND q.ShowId = sh.Id
        AND q.SalesChannelId = $salesChannelId AND q.SeatCategoryId = p.SeatCategoryId
 WHERE sh.TenantId = $tenantId AND sh.Id = $showId
   AND EXISTS (SELECT 1 FROM dbo.ShowSeat ss WHERE ss.TenantId = sh.TenantId AND ss.ShowId = sh.Id AND ss.SeatCategoryId = p.SeatCategoryId)
 ORDER BY p.SeatCategoryId;`;

/** The show, locked against staff changes until the transaction ends; undefined when it doesn't exist. */
const lockShow = async (ctx, showId) => (await rows(LOCK_SHOW_SQL, { tenantId: ctx.tenantId, showId }))[0];

/**
 * Why the show can't be sold at that moment, or null. Online sales end some minutes before or after the start
 * (D126); the box office sells until the closing job (D115).
 */
function saleProblem(show, side, now) {
  if (show.Status !== SHOW_STATUS.OPEN || show.EndsAtUtc <= now) return 'This show is not on sale.';
  if (show.BookingOpensAtUtc && show.BookingOpensAtUtc > now)
    return 'Booking for this show has not opened yet.';
  const closesAt = show.StartsAtUtc.getTime() + show.BookingClosesMinutes * MINUTE_MS;
  if (side === SALE_SIDES.ONLINE && now.getTime() >= closesAt) return 'Booking for this show has closed.';
  return null;
}

function assertOnSale(show, side, now) {
  const problem = saleProblem(show, side, now);
  if (problem) throw new ConflictError(CODES.SHOW_NOT_OPEN, problem);
}

const CHANNEL_ROW_SQL = `SELECT IsActive, ChannelType, AllowedModules FROM Master.SalesChannel
 WHERE TenantId = $tenantId AND SalesChannelId = $salesChannelId;`;

const sideOf = (channel) =>
  channel.ChannelType === CHANNEL_TYPES.OFFLINE ? SALE_SIDES.POS : SALE_SIDES.ONLINE;

/** Whether the seller's channel sells tickets at all, whatever the show. */
async function channelSellsTickets(ctx, seller) {
  const [c] = await rows(CHANNEL_ROW_SQL, { tenantId: ctx.tenantId, salesChannelId: seller.salesChannelId });
  return Boolean(c && sideOf(c) === seller.side && sellsTickets(c));
}

/**
 * Whether the seller's channel may sell this show now. The side must be the channel's own: an online partner on
 * the POS side would get past online blocks, quotas and the closing time.
 */
async function channelSells(ctx, seller, { showId, movieId }) {
  const [c] = await rows(CHANNEL_SQL, {
    tenantId: ctx.tenantId,
    showId,
    movieId,
    salesChannelId: seller.salesChannelId,
  });
  return Boolean(c && c.IsOpen && sideOf(c) === seller.side && maySellFilm(c, Boolean(c.FilmRefused)));
}

async function assertChannelSells(ctx, seller, at) {
  if (!(await channelSells(ctx, seller, at)))
    throw new ConflictError(CODES.CONFLICT, 'This show is not sold on this channel.', {
      reason: 'CHANNEL_CLOSED',
    });
}

/**
 * The show's categories by id. A quota counts online only: the box office ignores it.
 * @returns {Promise<Map<number, { pricePaise: number|null, opensAtUtc: Date|null, notOpenYet: boolean,
 *   limitSeats: number|null, usedSeats: number }>>}
 */
async function loadCategories(ctx, seller, showId) {
  const list = await rows(CATEGORIES_SQL, {
    tenantId: ctx.tenantId,
    showId,
    salesChannelId: seller.salesChannelId,
  });
  const online = seller.side === SALE_SIDES.ONLINE;
  return new Map(
    list.map((r) => [
      r.SeatCategoryId,
      {
        pricePaise: r.PricePaise === null ? null : Number(r.PricePaise),
        opensAtUtc: online ? r.OpensAtUtc : null,
        notOpenYet: online && r.NotOpenYet === 1,
        limitSeats: online ? r.LimitSeats : null,
        usedSeats: online ? (r.UsedSeats ?? 0) : 0,
      },
    ]),
  );
}

// Places still counted as used by holds that ran out and wait for the sweeper. A claim frees them when it needs
// them, so a read must not call them sold.
const EXPIRED_QUOTA_SQL = `SELECT h.ShowId, hq.SeatCategoryId, SUM(hq.Seats) AS Seats
  FROM OPENJSON($showIds) WITH (Id INT '$') x
  JOIN dbo.SeatHold h ON h.TenantId = $tenantId AND h.ShowId = x.Id AND h.Status = 'ACTIVE' AND h.ExpiresAtUtc < SYSUTCDATETIME()
  JOIN dbo.SeatHoldQuota hq ON hq.TenantId = h.TenantId AND hq.HoldId = h.Id AND hq.SalesChannelId = $salesChannelId
 GROUP BY h.ShowId, hq.SeatCategoryId;`;

/** For reads only. @returns {Promise<(showId: number, seatCategoryId: number) => number>} */
async function expiredQuota(ctx, seller, showIds) {
  // The box office has no quota.
  if (seller.side !== SALE_SIDES.ONLINE) return () => 0;
  const list = await rows(EXPIRED_QUOTA_SQL, {
    tenantId: ctx.tenantId,
    salesChannelId: seller.salesChannelId,
    showIds: JSON.stringify(showIds),
  });
  const seats = new Map(list.map((r) => [`${r.ShowId}:${r.SeatCategoryId}`, r.Seats]));
  return (showId, seatCategoryId) => seats.get(`${showId}:${seatCategoryId}`) ?? 0;
}

module.exports = {
  expiredQuota,
  lockShow,
  saleProblem,
  assertOnSale,
  channelSells,
  channelSellsTickets,
  assertChannelSells,
  loadCategories,
};
