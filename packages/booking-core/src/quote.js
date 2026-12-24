'use strict';
// Step 1 of a hold (docs/booking-engine.md → Prices and tax): what the seats cost, with the client's tax, read
// and asked before anything is locked. It also gives the quick refusals. It decides nothing about the seats:
// the claim checks everything that can change once more, under the show lock.
const { withTransaction, currentTransaction, withTenant, getModels, Op } = require('@cbp/db');
const { fieldError, ConflictError, UnprocessableError, NotFoundError, CODES } = require('@cbp/common/errors');
const { TENANT_SETTING_DEFAULTS, SHOW_STATUS } = require('@cbp/common/constants');
const { isoDay } = require('@cbp/common/time');
const { logger } = require('@cbp/common/logger');
const { createTicketTax, TaxError } = require('@cbp/tax/ticket');
const { rows } = require('./query');
const { ownerOf, scoped, findShow } = require('./seller');
const rules = require('./showRules');

const MAX_HELD_PER_SESSION = 20;
// The settings of a hold and what they may be: a typing mistake must not lock seats for a year.
const SETTINGS = Object.freeze({
  HOLD_TTL_SECONDS: { min: 60, max: 3600 },
  MAX_SEATS_PER_BOOKING: { min: 1, max: 50 },
  MAX_HELD_SEATS_PER_ADDRESS: { min: 1, max: 1000 },
});
const within = ({ min, max }, n) => Math.min(max, Math.max(min, n));

// The asked seats of the show's own layout version, and how many seats their couple group has.
const SEATS_SQL = `SELECT s.Id, s.Label, s.SeatCategoryId, c.Name AS Category, s.CoupleGroup,
       (SELECT COUNT(*) FROM dbo.Seat p WHERE p.TenantId = s.TenantId AND p.ScreenLayoutId = s.ScreenLayoutId
           AND p.CoupleGroup = s.CoupleGroup AND p.IsActive = 1) AS GroupSeats
  FROM OPENJSON($seatIds) WITH (SeatId BIGINT '$') x
  JOIN dbo.Seat s ON s.Id = x.SeatId
  JOIN dbo.SeatCategory c ON c.TenantId = s.TenantId AND c.Id = s.SeatCategoryId
 WHERE s.TenantId = $tenantId AND s.ScreenLayoutId = $layoutId AND s.IsActive = 1
 ORDER BY s.Id;`;

// Seats held at this moment besides the hold being replaced: by this session on other shows, and by the other
// sessions of the same address on this show.
const HELD_SQL = `SELECT
  (SELECT ISNULL(SUM(h.SeatCount), 0) FROM dbo.SeatHold h
    WHERE h.TenantId = $tenantId AND h.GuestSessionId = $guestSessionId AND h.Status = 'ACTIVE'
      AND h.ExpiresAtUtc > SYSUTCDATETIME() AND h.ShowId <> $showId) AS BySession,
  (SELECT ISNULL(SUM(h.SeatCount), 0) FROM dbo.SeatHold h
     JOIN dbo.GuestSession g ON g.TenantId = h.TenantId AND g.Id = h.GuestSessionId
     JOIN dbo.GuestSession me ON me.TenantId = g.TenantId AND me.IpHash = g.IpHash AND me.Id = $guestSessionId
    WHERE h.TenantId = $tenantId AND h.ShowId = $showId AND h.Status = 'ACTIVE'
      AND h.ExpiresAtUtc > SYSUTCDATETIME() AND h.GuestSessionId <> $guestSessionId) AS ByAddress;`;

async function loadSettings(ctx) {
  const stored = await getModels().TenantSetting.findAll({
    where: withTenant(ctx, { Key: { [Op.in]: Object.keys(SETTINGS) } }),
    attributes: ['Key', 'Value'],
  });
  const byKey = new Map(stored.map((s) => [s.Key, Number(s.Value)]));
  // A value that isn't a whole number above 0 counts as not set.
  return Object.fromEntries(
    Object.entries(SETTINGS).map(([key, limits]) => {
      const n = byKey.get(key);
      const value = Number.isSafeInteger(n) && n > 0 ? n : Number(TENANT_SETTING_DEFAULTS[key]);
      return [key, within(limits, value)];
    }),
  );
}

/** The asked seat ids in ascending order; 400 when there are none, too many, or one twice. */
function sortedIds(seatIds, max) {
  const ids = [...new Set(seatIds.map(Number))].sort((a, b) => a - b);
  if (!ids.length || ids.length !== seatIds.length || !ids.every((n) => Number.isSafeInteger(n) && n > 0))
    throw fieldError('body.seatIds', 'must be different seats');
  if (ids.length > max) throw fieldError('body.seatIds', `must not have more than ${max} seats`, 'array.max');
  return ids;
}

/** Couple seats are sold whole. The groups can't change while the show is on sale. */
function assertWholeCouples(seats) {
  const taken = new Map();
  for (const s of seats)
    if (s.CoupleGroup !== null) taken.set(s.CoupleGroup, (taken.get(s.CoupleGroup) ?? 0) + 1);
  const half = seats.filter((s) => s.CoupleGroup !== null && taken.get(s.CoupleGroup) !== s.GroupSeats);
  if (half.length)
    throw new UnprocessableError(CODES.UNPROCESSABLE, 'Couple seats are sold together.', {
      reason: 'COUPLE_SEATS',
      seats: half.map((s) => s.Label),
    });
}

/** A company may allow bookings larger than the limit per session: one of them must always fit (D122). */
async function assertNotHoarding(ctx, { guestSessionId }, showId, asked, settings) {
  if (guestSessionId === null) return;
  const [held] = await rows(HELD_SQL, { tenantId: ctx.tenantId, guestSessionId, showId });
  const perSession = Math.max(MAX_HELD_PER_SESSION, settings.MAX_SEATS_PER_BOOKING);
  if (held.BySession + asked > perSession || held.ByAddress + asked > settings.MAX_HELD_SEATS_PER_ADDRESS)
    throw new ConflictError(CODES.CONFLICT, 'Too many seats are being held. Finish or release them first.', {
      reason: 'TOO_MANY_HELD',
    });
}

/** @param {{ procedures: { hasTax: boolean, taxBreakup: Function } }} deps */
function createQuote({ procedures }) {
  const ticketTax = createTicketTax(procedures);

  /** One call of the client's procedure per different price. */
  async function taxes(ctx, show, prices) {
    try {
      const facts = await ticketTax.showFacts(ctx, {
        cinemaId: show.CinemaId,
        movieId: show.MovieId,
        languageId: show.LanguageId,
        businessDate: isoDay(show.BusinessDate),
      });
      const byPrice = new Map();
      for (const price of new Set(prices)) byPrice.set(price, await ticketTax.breakup(ctx, facts, price));
      return { facts, byPrice };
    } catch (err) {
      if (!(err instanceof TaxError)) throw err;
      // What exactly is wrong is for staff, not for a buyer.
      logger.error('tax of a hold refused', {
        requestId: ctx.requestId,
        tenantId: ctx.tenantId,
        showId: show.Id,
        reason: err.code,
      });
      throw new UnprocessableError(CODES.UNPROCESSABLE, 'These seats cannot be sold at the moment.', {
        reason: 'TAX_UNAVAILABLE',
      });
    }
  }

  /**
   * @param {object} ctx
   * @param {import('./seller').Seller} seller
   * @param {{ showId: number, seatIds: number[] }} input
   * @returns the seats in id order with price and tax, the total, and what the claim compares
   */
  return async function quote(ctx, seller, { showId, seatIds }) {
    // Inside a transaction it would run under that one's locks, and the client's procedure with it.
    if (currentTransaction()) throw new Error('quote must run before the transaction of the claim');
    const owner = ownerOf(seller);
    return withTransaction(ctx, async () => {
      const show = await findShow(ctx, seller, showId, [
        'Id',
        'CinemaId',
        'MovieId',
        'LanguageId',
        'ScreenLayoutId',
        'Status',
        'BusinessDate',
        'StartsAtUtc',
        'EndsAtUtc',
        'OpenedAtUtc',
        'BookingOpensAtUtc',
        'BookingClosesMinutesBefore',
      ]);
      // A draft was never announced, so it isn't there; nor is anything told about a show of another channel.
      if (show.Status === SHOW_STATUS.DRAFT) throw new NotFoundError('Show not found.');
      await rules.assertChannelSells(ctx, seller, { showId, movieId: show.MovieId });
      rules.assertOnSale(show, seller.side, new Date());
      const settings = await loadSettings(ctx);
      const ids = sortedIds(seatIds, settings.MAX_SEATS_PER_BOOKING);
      const seats = await rows(SEATS_SQL, {
        tenantId: ctx.tenantId,
        layoutId: show.ScreenLayoutId,
        seatIds: JSON.stringify(ids),
      });
      if (seats.length !== ids.length) throw fieldError('body.seatIds', 'must be seats of this show');
      assertWholeCouples(seats);
      await assertNotHoarding(ctx, owner, showId, ids.length, settings);

      const categories = await rules.loadCategories(ctx, seller, showId);
      const priceOf = (s) => categories.get(s.SeatCategoryId)?.pricePaise;
      // A show on sale has a price above 0 for every category.
      if (seats.some((s) => !priceOf(s)))
        throw new ConflictError(CODES.SHOW_NOT_OPEN, 'This show is not on sale.');
      const { facts, byPrice } = await taxes(scoped(ctx, seller), show, seats.map(priceOf));
      const quoted = seats.map((s) => ({
        seatId: Number(s.Id),
        label: s.Label,
        seatCategoryId: s.SeatCategoryId,
        category: s.Category,
        tax: byPrice.get(priceOf(s)),
      }));
      const totalPaise = quoted.reduce((sum, s) => sum + s.tax.receivablePaise, 0);
      if (totalPaise <= 0)
        throw new UnprocessableError(CODES.UNPROCESSABLE, 'Nothing would be left to pay.', {
          reason: 'ZERO_TOTAL',
        });
      return Object.freeze({
        showId,
        openedAtUtc: show.OpenedAtUtc,
        seats: quoted,
        totalPaise,
        facts,
        taxedAtUtc: new Date(),
        holdTtlSeconds: within(SETTINGS.HOLD_TTL_SECONDS, seller.holdTtlSeconds ?? settings.HOLD_TTL_SECONDS),
      });
    });
  };
}

module.exports = { createQuote, sortedIds, assertWholeCouples };
