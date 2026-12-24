'use strict';
// The shows a seller may sell on a date, with prices and free seats (docs/booking-engine.md → Reading availability).
// Free seats are counted from ShowSeat for one page of shows at a time. A read never decides a sale.
const { withTransaction } = require('@cbp/db');
const { SALE_SIDES } = require('@cbp/common/constants');
const { pageResult } = require('@cbp/common/pagination');
const { isoOrNull } = require('@cbp/common/time');
const { rows } = require('./query');
const { channelSellsTickets, expiredQuota, saleProblem } = require('./showRules');

// One statement per index: a cinema's day, or a film's day in every cinema. Both answer one row at least, so a
// page past the end still has the total. The film index is by time, so the business date gets a range around it.
const CINEMA_PAGE_SQL = `WITH m AS (
  SELECT sh.Id, sh.StartsAtUtc
    FROM dbo.Show sh
    JOIN dbo.ShowSalesChannel sc ON sc.TenantId = sh.TenantId AND sc.ShowId = sh.Id AND sc.SalesChannelId = $salesChannelId AND sc.IsOpen = 1
   WHERE sh.TenantId = $tenantId AND sh.CinemaId = $cinemaId AND sh.BusinessDate = CAST($date AS DATE)
     AND ($movieId IS NULL OR sh.MovieId = $movieId)
     AND sh.Status = 'OPEN' AND sh.EndsAtUtc > SYSUTCDATETIME()
     AND ($cinemaIds IS NULL OR EXISTS (SELECT 1 FROM OPENJSON($cinemaIds) WITH (Id INT '$') x WHERE x.Id = sh.CinemaId))
     AND NOT EXISTS (SELECT 1 FROM dbo.MovieSalesChannel mc
           WHERE mc.TenantId = sh.TenantId AND mc.MovieId = sh.MovieId AND mc.SalesChannelId = $salesChannelId AND mc.IsAllowed = 0))
SELECT t.Total, p.Id
  FROM (SELECT COUNT(*) AS Total FROM m) t
  LEFT JOIN (SELECT Id, StartsAtUtc FROM m ORDER BY StartsAtUtc, Id OFFSET $skip ROWS FETCH NEXT $take ROWS ONLY) p ON 1 = 1
 ORDER BY p.StartsAtUtc, p.Id;`;

const FILM_PAGE_SQL = `WITH m AS (
  SELECT sh.Id, sh.StartsAtUtc
    FROM dbo.Show sh
    JOIN dbo.ShowSalesChannel sc ON sc.TenantId = sh.TenantId AND sc.ShowId = sh.Id AND sc.SalesChannelId = $salesChannelId AND sc.IsOpen = 1
   WHERE sh.TenantId = $tenantId AND sh.MovieId = $movieId AND sh.BusinessDate = CAST($date AS DATE)
     AND sh.StartsAtUtc >= DATEADD(DAY, -1, CAST($date AS DATETIME2(3))) AND sh.StartsAtUtc < DATEADD(DAY, 3, CAST($date AS DATETIME2(3)))
     AND sh.Status = 'OPEN' AND sh.EndsAtUtc > SYSUTCDATETIME()
     AND ($cinemaIds IS NULL OR EXISTS (SELECT 1 FROM OPENJSON($cinemaIds) WITH (Id INT '$') x WHERE x.Id = sh.CinemaId))
     AND NOT EXISTS (SELECT 1 FROM dbo.MovieSalesChannel mc
           WHERE mc.TenantId = sh.TenantId AND mc.MovieId = sh.MovieId AND mc.SalesChannelId = $salesChannelId AND mc.IsAllowed = 0))
SELECT t.Total, p.Id
  FROM (SELECT COUNT(*) AS Total FROM m) t
  LEFT JOIN (SELECT Id, StartsAtUtc FROM m ORDER BY StartsAtUtc, Id OFFSET $skip ROWS FETCH NEXT $take ROWS ONLY) p ON 1 = 1
 ORDER BY p.StartsAtUtc, p.Id;`;

const SHOWS_SQL = `SELECT sh.Id, sh.CinemaId, ISNULL(ci.DisplayName, ci.Name) AS Cinema, tz.TimeZoneCode AS TimeZone, sc.Name AS Screen,
       sh.MovieId, mv.Title, l.Name AS Language, f.Name AS Format, f.Is3D, cr.Code AS CensorRating, cr.MinAge,
       CONVERT(CHAR(10), sh.BusinessDate, 23) AS BusinessDate, sh.StartsAtUtc, sh.EndsAtUtc, sh.Status,
       sh.BookingOpensAtUtc, sh.BookingClosesMinutesBefore
  FROM OPENJSON($showIds) WITH (Id INT '$') x
  JOIN dbo.Show sh ON sh.TenantId = $tenantId AND sh.Id = x.Id
  JOIN dbo.Cinema ci ON ci.TenantId = sh.TenantId AND ci.Id = sh.CinemaId
  JOIN Master.TimeZone tz ON tz.TimeZoneId = ci.TimeZoneId
  JOIN dbo.Screen sc ON sc.TenantId = sh.TenantId AND sc.Id = sh.ScreenId
  JOIN dbo.Movie mv ON mv.TenantId = sh.TenantId AND mv.Id = sh.MovieId
  JOIN dbo.Language l ON l.Id = sh.LanguageId
  JOIN dbo.MovieFormat f ON f.Id = sh.MovieFormatId
  JOIN dbo.CensorRating cr ON cr.Id = sh.CensorRatingId
 ORDER BY sh.StartsAtUtc, sh.Id;`;

// Free = what the claim would take and the seat map shows as A.
const CATEGORIES_SQL = `SELECT n.ShowId, n.SeatCategoryId, c.Name, c.ColorHex, n.FreeSeats,
       CASE WHEN f.Is3D = 1 THEN p.Price3dPaise ELSE p.PricePaise END AS PricePaise,
       q.OpensAtUtc, q.LimitSeats, q.UsedSeats, CASE WHEN q.OpensAtUtc > SYSUTCDATETIME() THEN 1 ELSE 0 END AS NotOpenYet
  FROM (SELECT ss.ShowId, ss.SeatCategoryId, SUM(CASE
           WHEN ss.SeatBlockId IS NOT NULL OR ($online = 1 AND ss.BlockedOnline = 1) OR ($online = 0 AND ss.BlockedPos = 1) THEN 0
           WHEN ss.Status = 'AVAILABLE' OR (ss.Status = 'HELD' AND ss.HoldExpiresAtUtc < SYSUTCDATETIME()) THEN 1
           ELSE 0 END) AS FreeSeats
          FROM OPENJSON($showIds) WITH (Id INT '$') x
          JOIN dbo.ShowSeat ss ON ss.TenantId = $tenantId AND ss.ShowId = x.Id
         GROUP BY ss.ShowId, ss.SeatCategoryId) n
  JOIN dbo.Show sh ON sh.TenantId = $tenantId AND sh.Id = n.ShowId
  JOIN dbo.MovieFormat f ON f.Id = sh.MovieFormatId
  JOIN dbo.ShowPrice p ON p.TenantId = $tenantId AND p.ShowId = n.ShowId AND p.SeatCategoryId = n.SeatCategoryId
  JOIN dbo.SeatCategory c ON c.TenantId = $tenantId AND c.Id = n.SeatCategoryId
  LEFT JOIN dbo.ShowOnlineQuota q ON q.TenantId = $tenantId AND q.ShowId = n.ShowId
        AND q.SalesChannelId = $salesChannelId AND q.SeatCategoryId = n.SeatCategoryId
 ORDER BY n.ShowId, c.SortOrder, c.Name;`;

/** A category as the buyer sees it: nothing left before it opens on this channel, and never more than its quota. */
function categoryView(r, online, expired) {
  const notOpenYet = online && r.NotOpenYet === 1;
  const quota =
    online && r.LimitSeats !== null
      ? Math.max(0, r.LimitSeats - r.UsedSeats + expired(r.ShowId, r.SeatCategoryId))
      : Infinity;
  return {
    seatCategoryId: r.SeatCategoryId,
    name: r.Name,
    colorHex: r.ColorHex,
    pricePaise: r.PricePaise === null ? null : Number(r.PricePaise),
    opensAtUtc: notOpenYet ? isoOrNull(r.OpensAtUtc) : null,
    seatsLeft: notOpenYet ? 0 : Math.min(r.FreeSeats, quota),
  };
}

const showView = (s, categories, side, now) => ({
  id: s.Id,
  cinema: { id: s.CinemaId, name: s.Cinema, timeZone: s.TimeZone },
  screen: s.Screen,
  movie: { id: s.MovieId, title: s.Title },
  language: s.Language,
  format: s.Format,
  censorRating: { code: s.CensorRating, minAge: s.MinAge },
  businessDate: s.BusinessDate,
  startsAtUtc: isoOrNull(s.StartsAtUtc),
  endsAtUtc: isoOrNull(s.EndsAtUtc),
  bookingOpensAtUtc: isoOrNull(s.BookingOpensAtUtc),
  onSale: saleProblem(s, side, now) === null,
  seatsLeft: categories.reduce((sum, c) => sum + c.seatsLeft, 0),
  categories,
});

/**
 * One page of shows, by start time.
 * @param {{ cinemaId?: number, movieId?: number, date: string, page: number, pageSize: number }} query a cinema, a
 *   film or both; `date` is the business date
 */
const listShows = (ctx, seller, { cinemaId = null, movieId = null, date, page, pageSize }) =>
  withTransaction(ctx, async () => {
    if (cinemaId === null && movieId === null) throw new Error('listShows needs a cinema or a film');
    const none = pageResult([], 0, { page, pageSize });
    if (!(await channelSellsTickets(ctx, seller))) return none;
    const at = { tenantId: ctx.tenantId, salesChannelId: seller.salesChannelId };
    const filter = {
      ...at,
      movieId,
      date,
      // Missing cinemas mean none (fail closed); null means every one.
      cinemaIds: seller.cinemaIds === null ? null : JSON.stringify(seller.cinemaIds ?? []),
      skip: (page - 1) * pageSize,
      take: pageSize,
    };
    const found =
      cinemaId === null
        ? await rows(FILM_PAGE_SQL, filter)
        : await rows(CINEMA_PAGE_SQL, { ...filter, cinemaId });
    const ids = found.filter((r) => r.Id !== null).map((r) => r.Id);
    if (!ids.length) return pageResult([], found[0].Total, { page, pageSize });

    const showIds = JSON.stringify(ids);
    const online = seller.side === SALE_SIDES.ONLINE;
    const shows = await rows(SHOWS_SQL, { tenantId: ctx.tenantId, showIds });
    const categories = Map.groupBy(
      await rows(CATEGORIES_SQL, { ...at, showIds, online: online ? 1 : 0 }),
      (r) => r.ShowId,
    );
    const expired = await expiredQuota(ctx, seller, ids);
    const now = new Date();
    const items = shows.map((s) =>
      showView(
        s,
        (categories.get(s.Id) ?? []).map((r) => categoryView(r, online, expired)),
        seller.side,
        now,
      ),
    );
    return pageResult(items, found[0].Total, { page, pageSize });
  });

module.exports = { listShows };
