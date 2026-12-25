'use strict';
// The seat map of a show (docs/booking-engine.md → Reading availability). The layout never changes while the show
// is on sale and is loaded once; the status is small and asked again and again. Both are in SeatId order, so
// letter n of the status belongs to seat n of the layout. A read never decides a sale.
const { withTransaction, withTenant, getModels } = require('@cbp/db');
const { NotFoundError } = require('@cbp/common/errors');
const { SHOW_STATUS, SEAT_TYPES, SALE_SIDES } = require('@cbp/common/constants');
const { isoOrNull } = require('@cbp/common/time');
const { rows } = require('./query');
const { findShow } = require('./seller');
const rules = require('./showRules');

// ShowSeat decides which seats there are, in both statements: the same rows, so the same order and number.
const LAYOUT_SEATS_SQL = `SELECT s.Id, s.GridX, s.GridY, s.SeatCategoryId, s.Label, s.SeatType, s.CoupleGroup
  FROM dbo.ShowSeat ss
  JOIN dbo.Seat s ON s.TenantId = ss.TenantId AND s.Id = ss.SeatId
 WHERE ss.TenantId = $tenantId AND ss.ShowId = $showId AND s.ScreenLayoutId = $layoutId
 ORDER BY ss.SeatId;`;

const LAYOUT_CATEGORIES_SQL = `SELECT c.Id, c.Name, c.ColorHex, c.IconSha256
  FROM dbo.SeatCategory c
 WHERE c.TenantId = $tenantId AND EXISTS (SELECT 1 FROM dbo.ShowPrice p
         WHERE p.TenantId = c.TenantId AND p.ShowId = $showId AND p.SeatCategoryId = c.Id)
   AND EXISTS (SELECT 1 FROM dbo.ShowSeat ss WHERE ss.TenantId = c.TenantId AND ss.ShowId = $showId AND ss.SeatCategoryId = c.Id)
 ORDER BY c.SortOrder, c.Name;`;

// A = can be had, T = taken (held, sold and blocked look the same), B = broken. An expired hold is free here as
// it is in the claim. The layout is read in the same statement, so the letters always belong to it.
const STATUS_SQL = `SELECT (SELECT sh.ScreenLayoutId FROM dbo.Show sh WHERE sh.TenantId = $tenantId AND sh.Id = $showId) AS LayoutId,
       STRING_AGG(CAST(CASE
         WHEN ss.BlockReason = 'BROKEN' AND $showBroken = 1 THEN 'B'
         WHEN ss.SeatBlockId IS NOT NULL OR ($online = 1 AND ss.BlockedOnline = 1) OR ($online = 0 AND ss.BlockedPos = 1) THEN 'T'
         WHEN ss.Status = 'AVAILABLE' OR (ss.Status = 'HELD' AND ss.HoldExpiresAtUtc < SYSUTCDATETIME()) THEN 'A'
         ELSE 'T' END AS VARCHAR(MAX)), '') WITHIN GROUP (ORDER BY ss.SeatId) AS Seats
  FROM dbo.ShowSeat ss
 WHERE ss.TenantId = $tenantId AND ss.ShowId = $showId;`;

/** A show this seller may sell; any other, and one that isn't on sale or is over, is 404. Reading needs no buyer. */
async function findSellable(ctx, seller, showId) {
  const show = await findShow(ctx, seller, showId, [
    'Id',
    'CinemaId',
    'MovieId',
    'ScreenLayoutId',
    'Status',
    'StartsAtUtc',
    'EndsAtUtc',
    'BookingOpensAtUtc',
    'BookingClosesMinutes',
  ]);
  if (
    show.Status !== SHOW_STATUS.OPEN ||
    show.EndsAtUtc <= new Date() ||
    !(await rules.channelSells(ctx, seller, { showId, movieId: show.MovieId }))
  )
    throw new NotFoundError('Show not found.');
  return show;
}

/**
 * The fixed part. `seats` rows are [seatId, x, y, index in categories, label]; the few seats that are more than a
 * plain chair are in `seatTypes` and `couples`, by seat id.
 */
const showLayout = (ctx, seller, showId) =>
  withTransaction(ctx, async () => {
    const show = await findSellable(ctx, seller, showId);
    const at = { tenantId: ctx.tenantId, showId };
    const grid = await getModels().ScreenLayout.findOne({
      where: withTenant(ctx, { Id: show.ScreenLayoutId }),
      attributes: ['GridRows', 'GridCols'],
    });
    const categories = await rows(LAYOUT_CATEGORIES_SQL, at);
    const seats = await rows(LAYOUT_SEATS_SQL, { ...at, layoutId: show.ScreenLayoutId });
    const indexOf = new Map(categories.map((c, i) => [c.Id, i]));
    // Taken off sale since the show was read, perhaps on sale again with another layout. A broken map would stay in
    // the browser's cache.
    if (!seats.length || seats.some((s) => !indexOf.has(s.SeatCategoryId)))
      throw new NotFoundError('Show not found.');
    const pick = (test, value) => Object.fromEntries(seats.filter(test).map((s) => [Number(s.Id), value(s)]));
    return {
      showId,
      layoutId: show.ScreenLayoutId,
      grid: { rows: grid.GridRows, cols: grid.GridCols },
      categories: categories.map((c) => ({
        id: c.Id,
        name: c.Name,
        colorHex: c.ColorHex,
        iconSha256: c.IconSha256,
      })),
      seats: seats.map((s) => [Number(s.Id), s.GridX, s.GridY, indexOf.get(s.SeatCategoryId), s.Label]),
      seatTypes: pick(
        (s) => s.SeatType !== SEAT_TYPES.NORMAL,
        (s) => s.SeatType,
      ),
      couples: pick(
        (s) => s.CoupleGroup !== null,
        (s) => s.CoupleGroup,
      ),
    };
  });

/** The changing part: one letter per seat, prices, and whether each category is open on this channel. */
const showStatus = (ctx, seller, showId) =>
  withTransaction(ctx, async () => {
    const show = await findSellable(ctx, seller, showId);
    const online = seller.side === SALE_SIDES.ONLINE;
    const cinema = await getModels().Cinema.findOne({
      where: withTenant(ctx, { Id: show.CinemaId }),
      attributes: ['ShowBrokenSeatsOnline'],
    });
    const [status] = await rows(STATUS_SQL, {
      tenantId: ctx.tenantId,
      showId,
      online: online ? 1 : 0,
      // The box office always sees which seats are broken.
      showBroken: !online || cinema.ShowBrokenSeatsOnline ? 1 : 0,
    });
    // Taken off sale since the show was read.
    if (!status?.Seats) throw new NotFoundError('Show not found.');
    const categories = await rules.loadCategories(ctx, seller, showId);
    const expired = await rules.expiredQuota(ctx, seller, [showId]);
    return {
      showId,
      layoutId: status.LayoutId,
      onSale: rules.saleProblem(show, seller.side, new Date()) === null,
      seats: status.Seats,
      categories: [...categories].map(([seatCategoryId, c]) => ({
        seatCategoryId,
        pricePaise: c.pricePaise,
        opensAtUtc: c.notOpenYet ? isoOrNull(c.opensAtUtc) : null,
        soldOut: c.limitSeats !== null && c.usedSeats - expired(showId, seatCategoryId) >= c.limitSeats,
      })),
    };
  });

module.exports = { showLayout, showStatus };
