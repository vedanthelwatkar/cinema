'use strict';
// A show's state and what may change while it sells (docs/backoffice.md → One state, D90, D94, D97, D105, D110).
//   POST /shows/:id/open            DRAFT → OPEN: picks the layout, checks prices and tax, creates the seats
//   POST /shows/open                the same for up to 50 shows, each in its own transaction
//   POST /shows/:id/take-off-sale   OPEN → DRAFT, only if it never had a booking and has no active hold
//   POST /shows/:id/close           OPEN → CLOSED
//   POST /shows/:id/cancel          DRAFT, OPEN or CLOSED → CANCELLED; its bookings too, when asked to
//   PUT  /shows/:id/sales           prices and channels of an OPEN show
// The tax of the prices is asked before the screen lock, so nobody waits on the client's procedure. Every price
// save gives the show a new rowVersion, so comparing that under the lock compares the prices too.
const {
  withTransaction,
  withDeadlockRetry,
  withTenant,
  getModels,
  getSequelize,
  QueryTypes,
  Op,
  LOCK,
} = require('@cbp/db');
const {
  AppError,
  invalid,
  staleWrite,
  ConflictError,
  ForbiddenError,
  UnprocessableError,
  CODES,
} = require('@cbp/common/errors');
const { audit } = require('@cbp/common/audit');
const { isoDay, isoOrNull } = require('@cbp/common/time');
const { SHOW_STATUS, LAYOUT_STATUS, HOLD_STATUS, MODULES, ACTIONS } = require('@cbp/common/constants');
const { holds } = require('@cbp/common/auth/middleware');
const { endExpiredHolds, countBookings, endShowSales } = require('@cbp/booking-core');
const { createTicketTax, TaxError } = require('@cbp/tax/ticket');
const { rowVersionB64 } = require('../masters/createMasterService');
const { lockScreens } = require('./screenLock');
const { recalculateBlocks } = require('./showSeats');
const { startLimit } = require('./batchTime');
const shows = require('./shows.service');
const rules = require('./showRules');

const m = () => getModels();
// D111: long enough to settle a show that broke down, far shorter than the 90 days its seats are kept.
const MAX_CANCEL_AFTER_END_MS = 24 * 60 * 60 * 1000;
const conflict = (reason, message, details) =>
  new ConflictError(CODES.CONFLICT, message, { reason, ...details });

// One statement for all seats: the category's own online flag and the seat rules of the cinema, the screen, the
// category or the one seat (D83). A rule for one half of a couple seat closes both (D122). The seat blocks follow from recalculateBlocks, the same rule as everywhere.
const INSERT_SHOW_SEATS_SQL = `INSERT INTO dbo.ShowSeat (ShowId, SeatId, TenantId, SeatCategoryId, Status, BlockedOnline, BlockedPos)
SELECT sh.Id, s.Id, s.TenantId, s.SeatCategoryId, 'AVAILABLE',
       CASE WHEN c.ShowOnline = 0 OR r.Online = 1 THEN 1 ELSE 0 END, ISNULL(r.Pos, 0)
  FROM dbo.Show sh
  JOIN dbo.Seat s ON s.TenantId = sh.TenantId AND s.ScreenLayoutId = sh.ScreenLayoutId AND s.IsActive = 1
  JOIN dbo.SeatCategory c ON c.TenantId = s.TenantId AND c.Id = s.SeatCategoryId
  LEFT JOIN dbo.Seat o ON o.TenantId = s.TenantId AND o.ScreenLayoutId = s.ScreenLayoutId AND o.CoupleGroup = s.CoupleGroup AND o.Id <> s.Id
 OUTER APPLY (
   SELECT MAX(CASE x.BlockFor WHEN 'ONLINE' THEN 1 ELSE 0 END) AS Online, MAX(CASE x.BlockFor WHEN 'POS' THEN 1 ELSE 0 END) AS Pos
     FROM dbo.SeatChannelRule x
    WHERE x.TenantId = sh.TenantId AND x.CinemaId = sh.CinemaId AND (x.ScreenId IS NULL OR x.ScreenId = sh.ScreenId)
      AND (x.SeatCategoryId IS NULL OR x.SeatCategoryId = s.SeatCategoryId) AND (x.SeatLabel IS NULL OR x.SeatLabel IN (s.Label, o.Label))) AS r
 WHERE sh.TenantId = :tenantId AND sh.Id = :showId;`;

// Both kinds of online seat rule, fixed for this show (D97, D105): the percentage is of all seats of the category.
const INSERT_QUOTAS_SQL = `INSERT INTO dbo.ShowOnlineQuota (TenantId, ShowId, SalesChannelId, SeatCategoryId, OpensAtUtc, LimitSeats)
SELECT sh.TenantId, sh.Id, r.SalesChannelId, r.SeatCategoryId,
       DATEADD(MINUTE, -r.ReleaseMinutesBeforeShow, sh.StartsAtUtc), n.Seats * r.MaxOnlinePercent / 100
  FROM dbo.Show sh
  JOIN dbo.OnlineSeatRule r ON r.TenantId = sh.TenantId AND r.ScreenId = sh.ScreenId
  JOIN (SELECT ss.SeatCategoryId, COUNT(*) AS Seats FROM dbo.ShowSeat ss
         WHERE ss.TenantId = :tenantId AND ss.ShowId = :showId GROUP BY ss.SeatCategoryId) AS n ON n.SeatCategoryId = r.SeatCategoryId
 WHERE sh.TenantId = :tenantId AND sh.Id = :showId;`;

const CLEAR_SEATS_SQL = `DELETE FROM dbo.ShowOnlineQuota WHERE TenantId = :tenantId AND ShowId = :showId;
DELETE FROM dbo.ShowSeat WHERE TenantId = :tenantId AND ShowId = :showId;`;

// The seat categories of a layout version, by name.
const LAYOUT_CATEGORIES_SQL = `SELECT c.Id, c.Name FROM dbo.SeatCategory c
 WHERE c.TenantId = :tenantId AND EXISTS (SELECT 1 FROM dbo.Seat s
   WHERE s.TenantId = c.TenantId AND s.ScreenLayoutId = :layoutId AND s.SeatCategoryId = c.Id AND s.IsActive = 1)
 ORDER BY c.Name;`;

const query = (sql, replacements, type = QueryTypes.SELECT) =>
  getSequelize().query(sql, { replacements, type });

/** The published version a show of that business date uses (D81): the highest one whose dates hold it. */
async function layoutFor(ctx, show) {
  const date = isoDay(show.BusinessDate);
  const [row] = await m().ScreenLayout.findAll({
    where: withTenant(ctx, {
      ScreenId: show.ScreenId,
      Status: LAYOUT_STATUS.PUBLISHED,
      [Op.and]: [
        { [Op.or]: [{ EffectiveFromDate: null }, { EffectiveFromDate: { [Op.lte]: date } }] },
        { [Op.or]: [{ EffectiveToDate: null }, { EffectiveToDate: { [Op.gte]: date } }] },
      ],
    }),
    attributes: ['Id'],
    order: [['Version', 'DESC']],
    limit: 1,
  });
  if (!row) throw conflict('NO_LAYOUT', 'This screen has no published seat layout for that date.');
  return row.Id;
}

const isThreeD = async (show) =>
  (await m().MovieFormat.findOne({ where: { Id: show.MovieFormatId }, attributes: ['Is3D'] })).Is3D;

/**
 * What each category of the layout sells at: its price and, in a 3D show, the 3D extra on top (D124, the engine's
 * own rule). 422 listing the ones without a price above 0, or in a 3D show without an extra (0 is one).
 */
async function sellingPrices(ctx, show, layoutId, prices) {
  const categories = await query(LAYOUT_CATEGORIES_SQL, { tenantId: ctx.tenantId, layoutId });
  const threeD = await isThreeD(show);
  const byId = new Map(prices.map((p) => [p.seatCategoryId, p]));
  const assertNoneMissing = (column, message, isMissing) => {
    const missing = categories.filter((c) => isMissing(byId.get(c.Id)?.[column] ?? null));
    if (missing.length)
      throw new UnprocessableError(CODES.UNPROCESSABLE, message, {
        reason: 'PRICES_MISSING',
        column,
        categories: missing.map((c) => ({ seatCategoryId: c.Id, name: c.Name })),
      });
  };
  assertNoneMissing('pricePaise', 'Every seat category needs a price above 0.', (paise) => !paise);
  if (threeD)
    assertNoneMissing(
      'price3dPaise',
      'Every seat category of a 3D show needs its 3D extra.',
      (paise) => paise === null,
    );
  return categories.map((c) => {
    const { pricePaise, price3dPaise } = byId.get(c.Id);
    return { seatCategoryId: c.Id, name: c.Name, pricePaise: pricePaise + (threeD ? price3dPaise : 0) };
  });
}

const clearSeats = (ctx, showId) =>
  query(CLEAR_SEATS_SQL, { tenantId: ctx.tenantId, showId }, QueryTypes.RAW);

/**
 * 409 unless a show may become a draft again: it never had a booking (one that was cancelled counts, D111) and
 * nobody is buying a seat. After the show's own update. Holds that ran out end here: one left ACTIVE would later
 * give its places back to the new quota rows of the show opened again.
 */
async function assertNeverSold(ctx, showId) {
  const { total } = await countBookings(ctx, showId);
  if (total)
    throw conflict('HAS_BOOKINGS', 'Tickets of this show were sold, so it cannot be taken off sale.', {
      bookings: total,
    });
  await endExpiredHolds(ctx, showId);
  const held = await m().SeatHold.findOne({
    where: withTenant(ctx, { ShowId: showId, Status: HOLD_STATUS.ACTIVE }),
    attributes: ['Id'],
    ...LOCK.COMMITTED,
  });
  if (held) throw conflict('SEATS_SOLD', 'Seats of this show are being bought at this moment.');
}

/** @param {{ procedures: { hasTax: boolean, taxBreakup: Function } }} deps */
function createShowSales({ procedures }) {
  const ticketTax = createTicketTax(procedures);

  /** 422 unless the client's tax procedure accepts every price: one call per different price (D105). */
  async function assertTaxed(ctx, show, prices) {
    if (!prices.length) return;
    const refused = new Map();
    try {
      const facts = await ticketTax.showFacts(ctx, {
        cinemaId: show.CinemaId,
        movieId: show.MovieId,
        languageId: show.LanguageId,
        businessDate: isoDay(show.BusinessDate),
      });
      for (const price of new Set(prices.map((p) => p.pricePaise)))
        try {
          await ticketTax.breakup(ctx, facts, price);
        } catch (err) {
          if (!(err instanceof TaxError)) throw err;
          refused.set(price, err.code);
        }
    } catch (err) {
      if (!(err instanceof TaxError)) throw err;
      throw new UnprocessableError(CODES.UNPROCESSABLE, err.message, { reason: err.code });
    }
    if (refused.size)
      throw new UnprocessableError(CODES.UNPROCESSABLE, 'The tax of some prices cannot be worked out.', {
        reason: 'TAX_REFUSED',
        categories: prices
          .filter((p) => refused.has(p.pricePaise))
          .map((p) => ({ ...p, taxReason: refused.get(p.pricePaise) })),
      });
  }

  const expect = (show, rowVersion) => {
    if (rowVersionB64(show) !== rowVersion) throw staleWrite();
  };

  /** Everything after "find the show, take the screen lock, read it again" (D91). */
  const underLock = (ctx, id, rowVersion, fn) =>
    withDeadlockRetry(() =>
      withTransaction(ctx, async () => {
        const seen = await shows.findShow(ctx, id, ['Id', 'ScreenId']);
        await lockScreens(ctx, [seen.ScreenId]);
        const show = await shows.findShow(ctx, id);
        expect(show, rowVersion);
        return fn(show);
      }),
    );

  /** Compare-and-set on the show row: it waits for every hold and confirm that is running (D93). */
  async function change(ctx, show, values) {
    const [n] = await m().Show.update(
      { ...values, UpdatedBy: ctx.userId },
      {
        where: withTenant(ctx, { Id: show.Id, Status: show.Status, RowVersion: show.RowVersion }),
        fields: [...Object.keys(values), 'UpdatedBy', 'UpdatedAtUtc'],
      },
    );
    if (n !== 1) throw staleWrite();
  }

  async function finish(ctx, action, show, extra = {}) {
    const after = await shows.detailOf(ctx, show.Id);
    await audit(ctx, {
      action,
      entity: 'Show',
      entityId: show.Id,
      before: { status: show.Status, ...extra.before },
      after: { status: after.status, ...extra.after },
    });
    return after;
  }

  function assertCanOpen(show) {
    if (show.Status !== SHOW_STATUS.DRAFT) throw conflict('NOT_DRAFT', 'Only a draft show can be opened.');
    if (show.StartsAtUtc <= new Date()) throw conflict('SHOW_STARTED', 'The start of this show has passed.');
  }

  /**
   * The show's screen, cinema and film must still be active (held until the show is open), and the film and the
   * screen may have been changed since the draft was saved: its language, format, sound and release date again.
   */
  async function assertStillAllowed(ctx, show) {
    const inactive = (name) => conflict('REF_INACTIVE', `The ${name} of this show is inactive.`);
    for (const [model, Id, name] of [
      ['Screen', show.ScreenId, 'screen'],
      ['Cinema', show.CinemaId, 'cinema'],
    ]) {
      const row = await m()[model].findOne({
        where: withTenant(ctx, { Id, IsActive: true }),
        attributes: ['Id'],
        ...LOCK.HOLD,
      });
      if (!row) throw inactive(name);
    }
    const choice = {
      screenId: show.ScreenId,
      movieId: show.MovieId,
      languageId: show.LanguageId,
      movieFormatId: show.MovieFormatId,
      soundFormatId: show.SoundFormatId ?? null,
      censorRatingId: show.CensorRatingId,
      businessDate: isoDay(show.BusinessDate),
      isPaidPreview: Boolean(show.IsPaidPreview),
    };
    const refs = await rules.loadRefs(ctx, [choice]);
    const film = refs.films.get(show.MovieId);
    if (!film) throw inactive('film');
    const problems = [
      ...rules.choiceProblems(choice, film, refs, show.CensorRatingId),
      ...rules.releaseProblems(choice, film),
    ];
    if (problems.length)
      throw conflict(
        'NOT_ALLOWED_NOW',
        'The film or the screen was changed and no longer allows this show. Edit the show first.',
        { problems: problems.map(({ path, message }) => ({ field: path.replace('body.', ''), message })) },
      );
  }

  async function open(ctx, id, { rowVersion }) {
    const checked = await withTransaction(ctx, async () => {
      const show = await shows.findShow(ctx, id);
      expect(show, rowVersion);
      assertCanOpen(show);
      const prices = await sellingPrices(
        ctx,
        show,
        await layoutFor(ctx, show),
        await shows.loadPrices(ctx, id),
      );
      try {
        await assertTaxed(ctx, show, prices);
      } catch (err) {
        // A film changed since the draft was saved: say what changed, not that it can't be taxed.
        if (err.details?.reason === 'TAX_INPUT_INVALID') await assertStillAllowed(ctx, show);
        throw err;
      }
      return new Set(prices.map((p) => p.pricePaise));
    });
    return underLock(ctx, id, rowVersion, async (show) => {
      assertCanOpen(show);
      await assertStillAllowed(ctx, show);
      const layoutId = await layoutFor(ctx, show);
      const prices = await sellingPrices(ctx, show, layoutId, await shows.loadPrices(ctx, id));
      // Another layout was published meanwhile and sells a category at a price nobody checked.
      if (prices.some((p) => !checked.has(p.pricePaise))) throw staleWrite();
      await change(ctx, show, {
        Status: SHOW_STATUS.OPEN,
        ScreenLayoutId: layoutId,
        OpenedAtUtc: new Date(),
        HouseSeatsReleasedAtUtc: null,
      });
      const ids = { tenantId: ctx.tenantId, showId: id };
      await query(INSERT_SHOW_SEATS_SQL, ids, QueryTypes.RAW);
      await query(INSERT_QUOTAS_SQL, ids, QueryTypes.RAW);
      await recalculateBlocks(ctx, show.ScreenId, { showId: id });
      return finish(ctx, 'SHOW_OPENED', show, { after: { screenLayoutId: layoutId, prices } });
    });
  }

  /** One transaction per show, so a refused one doesn't undo the others. */
  async function openMany(ctx, { shows: items }) {
    const results = [];
    const mayStart = startLimit();
    for (const { id, rowVersion } of items)
      try {
        mayStart();
        await open(ctx, id, { rowVersion });
        results.push({ id, opened: true, error: null });
      } catch (err) {
        // A real fault is a 500; the shows opened before it stay open, and the schedule shows them.
        if (!(err instanceof AppError)) throw err;
        const { code, message, details = null } = err;
        results.push({ id, opened: false, error: { code, message, details } });
      }
    return { items: results };
  }

  /** A show that was sold loses its seats to the purge job, and would then look as if nothing was sold (D111). */
  const assertEndedRecently = (show, at, what) => {
    if (at - show.EndsAtUtc > MAX_CANCEL_AFTER_END_MS)
      throw conflict('SHOW_ENDED', `This show ended more than 24 hours ago and can no longer be ${what}.`);
  };

  const takeOffSale = (ctx, id, { rowVersion }) =>
    underLock(ctx, id, rowVersion, async (show) => {
      if (show.Status !== SHOW_STATUS.OPEN)
        throw new ConflictError(CODES.SHOW_NOT_OPEN, 'This show is not on sale.');
      // As a draft it could be cancelled at any time.
      assertEndedRecently(show, new Date(), 'taken off sale');
      await change(ctx, show, {
        Status: SHOW_STATUS.DRAFT,
        ScreenLayoutId: null,
        OpenedAtUtc: null,
        HouseSeatsReleasedAtUtc: null,
      });
      await assertNeverSold(ctx, id);
      await clearSeats(ctx, id);
      return finish(ctx, 'SHOW_TAKEN_OFF_SALE', show);
    });

  const close = (ctx, id, { rowVersion }) =>
    underLock(ctx, id, rowVersion, async (show) => {
      if (show.Status !== SHOW_STATUS.OPEN)
        throw new ConflictError(CODES.SHOW_NOT_OPEN, 'This show is not on sale.');
      await change(ctx, show, { Status: SHOW_STATUS.CLOSED });
      return finish(ctx, 'SHOW_CLOSED', show);
    });

  /**
   * Bookings are only cancelled when asked for, by a user who may. A show that ever had one keeps its seats and
   * layout version (D111); any other gives them up (D110).
   */
  async function cancel(ctx, id, { rowVersion, cancelBookings }) {
    if (cancelBookings && !holds(ctx, MODULES.Bookings, ACTIONS.edit))
      throw new ForbiddenError('You may not cancel bookings.');
    return underLock(ctx, id, rowVersion, async (show) => {
      if (show.Status === SHOW_STATUS.CANCELLED)
        throw conflict('SHOW_CANCELLED', 'This show is already cancelled.');
      const at = new Date();
      if (show.Status !== SHOW_STATUS.DRAFT) assertEndedRecently(show, at, 'cancelled');
      // The update first: it waits for every purchase under way, and only then are the bookings counted (D93).
      await change(ctx, show, { Status: SHOW_STATUS.CANCELLED, CancelledAtUtc: at });
      const { total, confirmed } = await countBookings(ctx, id);
      if (confirmed && !cancelBookings)
        throw conflict('HAS_BOOKINGS', `This show has confirmed bookings: ${confirmed}.`, {
          bookings: confirmed,
        });
      const ended = await endShowSales(ctx, id, { by: `staff:${ctx.userId}`, reason: 'Show cancelled' });
      if (!total) {
        await clearSeats(ctx, id);
        await m().Show.update(
          { ScreenLayoutId: null },
          { where: withTenant(ctx, { Id: id }), fields: ['ScreenLayoutId'] },
        );
      }
      return finish(ctx, 'SHOW_CANCELLED', show, {
        after: {
          cancelledAtUtc: isoOrNull(at),
          bookingsCancelled: ended.bookings,
          holdsEnded: ended.holds,
        },
      });
    });
  }

  /** Prices (for new holds) and channels of a show on sale that has not ended. A price can't be emptied or set to 0. */
  async function updateSales(ctx, id, { rowVersion, ...input }) {
    const read = async (show) => {
      if (show.Status !== SHOW_STATUS.OPEN)
        throw new ConflictError(CODES.SHOW_NOT_OPEN, 'This show is not on sale.');
      if (show.EndsAtUtc <= new Date())
        throw new ConflictError(CODES.SHOW_NOT_OPEN, 'This show has ended and is no longer on sale.');
      const before = await shows.loadPrices(ctx, id);
      const changes = shows.priceChanges(before, input.prices);
      const channels = await rules.channelsOf(ctx, show.MovieId, await shows.storedChannels(ctx, id));
      const { wanted, problems } = rules.chooseChannels(input, channels, {
        isNew: false,
        filmChanged: false,
      });
      problems.push(...(await shows.priceProblems(ctx, input, before, changes)));
      if (problems.length) throw invalid(problems);
      return { before, changes, channels, wanted };
    };
    if (input.prices)
      await withTransaction(ctx, async () => {
        const show = await shows.findShow(ctx, id);
        expect(show, rowVersion);
        const { changes } = await read(show);
        const changed = new Set(changes.map((c) => c.seatCategoryId));
        const prices = await sellingPrices(ctx, show, show.ScreenLayoutId, input.prices);
        await assertTaxed(
          ctx,
          show,
          prices.filter((p) => changed.has(p.seatCategoryId)),
        );
      });
    return underLock(ctx, id, rowVersion, async (show) => {
      const { before, changes, channels, wanted } = await read(show);
      const open = (list) => list.filter((c) => c.isOpen).map((c) => c.salesChannelId);
      await change(ctx, show, {});
      await shows.savePrices(ctx, id, changes);
      await shows.saveChannels(ctx, id, wanted);
      return finish(ctx, 'SHOW_SALES_UPDATED', show, {
        before: { prices: before, openChannels: open(channels) },
        after: { prices: input.prices ?? before, openChannels: open(wanted) },
      });
    });
  }

  return { open, openMany, takeOffSale, close, cancel, updateSales };
}

module.exports = {
  createShowSales,
  INSERT_SHOW_SEATS_SQL,
  INSERT_QUOTAS_SQL,
  CLEAR_SEATS_SQL,
  LAYOUT_CATEGORIES_SQL,
};
