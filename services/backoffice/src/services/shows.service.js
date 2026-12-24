'use strict';
// Shows (docs/backoffice.md → Scheduling, D90–D97, D105, D109).
//   GET  /shows                      the schedule of one cinema for a range of business dates
//   GET  /shows/:id                  one show with its prices and sales channels
//   POST /shows                      add a show (DRAFT)
//   PUT  /shows/:id                  change a draft, prices and channels included
//   GET  /shows/:id/price-history    every price change, newest first
// A save is one transaction: scoped read of the screen, screen lock, read again, check, write, audit.
const {
  withDeadlockRetry,
  withTransaction,
  withTenant,
  cinemaScope,
  inCinemaScope,
  getModels,
  Op,
  LOCK,
} = require('@cbp/db');
const {
  invalid,
  staleWrite,
  NotFoundError,
  ForbiddenError,
  ConflictError,
  CODES,
} = require('@cbp/common/errors');
const { audit } = require('@cbp/common/audit');
const { isoDay, isoOrNull } = require('@cbp/common/time');
const { toFindOptions, pageResult, encodeCursor } = require('@cbp/common/pagination');
const { SHOW_STATUS, PRICE_SOURCE, MODULES, ACTIONS } = require('@cbp/common/constants');
const { SHOW_SORT } = require('../validators/shows.validators');
const { rowVersionB64 } = require('../masters/createMasterService');
const { clockOfCinema } = require('./cinemaClock');
const { lockScreens } = require('./screenLock');
const { addedInactive } = require('./addedRefs');
const rules = require('./showRules');

const { detail } = rules;
const m = () => getModels();

const SHOW_ATTRS = [
  'Id',
  'CinemaId',
  'ScreenId',
  'MovieId',
  'LanguageId',
  'MovieFormatId',
  'SoundFormatId',
  'CensorRatingId',
  'ScreenLayoutId',
  'BusinessDate',
  'StartsAtUtc',
  'EndsAtUtc',
  'DurationMinutes',
  'IntervalMinutes',
  'EndCreditMinutes',
  'TrailerMinutes',
  'CleaningMinutes',
  'BookingOpensAtUtc',
  'BookingClosesMinutesBefore',
  'Status',
  'IsSpecialShow',
  'IsPaidPreview',
  'OpenedAtUtc',
  'CancelledAtUtc',
  'Remarks',
  'RowVersion',
];

const showDto = (r, clock, { screenName, movieTitle }) => ({
  id: r.Id,
  cinemaId: r.CinemaId,
  screenId: r.ScreenId,
  screenName,
  movieId: r.MovieId,
  movieTitle,
  languageId: r.LanguageId,
  movieFormatId: r.MovieFormatId,
  soundFormatId: r.SoundFormatId ?? null,
  censorRatingId: r.CensorRatingId,
  screenLayoutId: r.ScreenLayoutId ?? null,
  businessDate: isoDay(r.BusinessDate),
  time: clock.timeOf(r.StartsAtUtc),
  startsAtUtc: isoOrNull(r.StartsAtUtc),
  endsAtUtc: isoOrNull(r.EndsAtUtc),
  durationMinutes: r.DurationMinutes,
  intervalMinutes: r.IntervalMinutes,
  endCreditMinutes: r.EndCreditMinutes ?? null,
  trailerMinutes: r.TrailerMinutes,
  cleaningMinutes: r.CleaningMinutes,
  bookingOpensAtUtc: isoOrNull(r.BookingOpensAtUtc),
  bookingClosesMinutesBefore: r.BookingClosesMinutesBefore,
  status: r.Status,
  isSpecialShow: Boolean(r.IsSpecialShow),
  isPaidPreview: Boolean(r.IsPaidPreview),
  openedAtUtc: isoOrNull(r.OpenedAtUtc),
  cancelledAtUtc: isoOrNull(r.CancelledAtUtc),
  remarks: r.Remarks ?? null,
  rowVersion: rowVersionB64(r),
});

/** Screen names and film titles of some shows: one query each. */
async function namesOf(ctx, rows) {
  const load = async (model, column, label) => {
    const found = await m()[model].findAll({
      where: withTenant(ctx, { Id: { [Op.in]: [...new Set(rows.map((r) => r[column]))] } }),
      attributes: ['Id', label],
    });
    return new Map(found.map((x) => [x.Id, x[label]]));
  };
  const screens = await load('Screen', 'ScreenId', 'Name');
  const films = await load('Movie', 'MovieId', 'Title');
  return (r) => ({ screenName: screens.get(r.ScreenId), movieTitle: films.get(r.MovieId) });
}

const paise = (v) => (v === null || v === undefined ? null : Number(v));

async function loadPrices(ctx, showId) {
  const rows = await m().ShowPrice.findAll({
    where: withTenant(ctx, { ShowId: showId }),
    attributes: ['SeatCategoryId', 'PricePaise', 'Price3dPaise'],
    order: [['SeatCategoryId', 'ASC']],
  });
  return rows.map((r) => ({
    seatCategoryId: r.SeatCategoryId,
    pricePaise: paise(r.PricePaise),
    price3dPaise: paise(r.Price3dPaise),
  }));
}

async function storedChannels(ctx, showId) {
  const rows = await m().ShowSalesChannel.findAll({
    where: withTenant(ctx, { ShowId: showId }),
    attributes: ['SalesChannelId', 'IsOpen'],
  });
  return new Map(rows.map((r) => [r.SalesChannelId, Boolean(r.IsOpen)]));
}

/** 404 when it doesn't exist, is another company's or in a cinema the caller can't see. */
async function findShow(ctx, id, attributes = SHOW_ATTRS) {
  const row = await m().Show.findOne({
    where: withTenant(ctx, { Id: id, ...cinemaScope(ctx, 'CinemaId') }),
    attributes,
  });
  if (!row) throw new NotFoundError();
  return row;
}

/** A show with its prices and channels. The row is read first: a save in between can only cause a 409. */
async function detailOf(ctx, id, clock) {
  const row = await findShow(ctx, id);
  const nameOf = await namesOf(ctx, [row]);
  const prices = await loadPrices(ctx, id);
  const salesChannels = await rules.channelsOf(ctx, row.MovieId, await storedChannels(ctx, id));
  return {
    ...showDto(row, clock || (await clockOfCinema(ctx, row.CinemaId)), nameOf(row)),
    prices,
    salesChannels,
  };
}

function list(ctx, query) {
  const { cinemaId, fromDate, toDate, screenId, movieId, status } = query;
  if (toDate < fromDate)
    throw invalid([{ path: 'query.toDate', message: 'must be on or after fromDate', type: 'date.min' }]);
  if (Date.parse(toDate) - Date.parse(fromDate) > 31 * 864e5)
    throw invalid([
      { path: 'query.toDate', message: 'must be at most 31 days after fromDate', type: 'date.max' },
    ]);
  return withTransaction(ctx, async () => {
    if (!inCinemaScope(ctx, cinemaId)) throw new NotFoundError();
    const clock = await clockOfCinema(ctx, cinemaId);
    const { rows, count } = await m().Show.findAndCountAll({
      where: withTenant(ctx, {
        CinemaId: cinemaId,
        BusinessDate: { [Op.gte]: fromDate, [Op.lte]: toDate },
        ...(screenId ? { ScreenId: screenId } : {}),
        ...(movieId ? { MovieId: movieId } : {}),
        ...(status ? { Status: status } : {}),
      }),
      attributes: SHOW_ATTRS,
      ...toFindOptions(query, SHOW_SORT),
    });
    const nameOf = await namesOf(ctx, rows);
    return pageResult(
      rows.map((r) => showDto(r, clock, nameOf(r))),
      count,
      query,
    );
  });
}

const get = (ctx, id) => withTransaction(ctx, () => detailOf(ctx, id));

/** The screen of a body: one outside the caller's cinemas is refused like one that doesn't exist. */
async function findScreen(ctx, id) {
  const screen = await m().Screen.findOne({
    where: withTenant(ctx, { Id: id, IsActive: true, ...cinemaScope(ctx, 'CinemaId') }),
    attributes: ['Id', 'CinemaId', 'CleaningMinutes'],
  });
  if (!screen) throw invalid([detail('screenId', 'does not exist or is inactive')]);
  return screen;
}

/**
 * The show's columns from the input: every rule checked, all problems of the fields in one 400.
 * Runs under the screen lock. `existing` = the draft being changed.
 */
async function resolve(ctx, input, existing) {
  const screen = await findScreen(ctx, input.screenId);
  // D105: the times come from the cinema's zone and day start. This shared lock makes a change of either
  // wait for us and then see this show (cinemaMasters).
  const cinema = await m().Cinema.findOne({
    where: withTenant(ctx, { Id: screen.CinemaId, IsActive: true }),
    attributes: ['Id'],
    ...LOCK.HOLD,
  });
  if (!cinema) throw invalid([detail('screenId', 'is in an inactive cinema')]);
  const clock = await clockOfCinema(ctx, screen.CinemaId);
  const film = await rules.loadFilm(ctx, input.movieId);
  if (!film) throw invalid([detail('movieId', 'does not exist or is inactive')]);

  // Copied from the film when the film is chosen; a film edited later doesn't move a saved show.
  const same = existing && existing.MovieId === film.Id ? existing : null;
  const DurationMinutes = same ? same.DurationMinutes : film.DurationMinutes;
  const IntervalMinutes =
    input.intervalMinutes ??
    (same ? same.IntervalMinutes : await rules.filmInterval(ctx, film, screen.CinemaId));
  const EndCreditMinutes =
    input.endCreditMinutes === undefined ? (same || film).EndCreditMinutes : input.endCreditMinutes;

  const problems = await rules.choiceProblems(ctx, input, film, same?.CensorRatingId);
  const { start, problems: startProblems } = rules.startOf(input, film, clock, existing?.StartsAtUtc);
  problems.push(...startProblems);
  if (IntervalMinutes >= DurationMinutes)
    problems.push(detail('intervalMinutes', 'must be shorter than the film', 'number.less'));
  if ((EndCreditMinutes ?? 0) >= DurationMinutes)
    problems.push(detail('endCreditMinutes', 'must be shorter than the film', 'number.less'));

  return {
    clock,
    problems,
    values: {
      CinemaId: screen.CinemaId,
      ScreenId: screen.Id,
      MovieId: film.Id,
      LanguageId: input.languageId,
      MovieFormatId: input.movieFormatId,
      SoundFormatId: input.soundFormatId,
      CensorRatingId: input.censorRatingId ?? (same || film).CensorRatingId,
      BusinessDate: input.businessDate,
      StartsAtUtc: start,
      // D97: the end credits are part of the film's length.
      EndsAtUtc: start && rules.addMinutes(start, input.trailerMinutes + DurationMinutes + IntervalMinutes),
      DurationMinutes,
      IntervalMinutes,
      EndCreditMinutes: EndCreditMinutes ?? null,
      TrailerMinutes: input.trailerMinutes,
      CleaningMinutes:
        existing && existing.ScreenId === screen.Id ? existing.CleaningMinutes : screen.CleaningMinutes,
      BookingOpensAtUtc: input.bookingOpensAtUtc ? new Date(input.bookingOpensAtUtc) : null,
      BookingClosesMinutesBefore: input.bookingClosesMinutesBefore,
      IsSpecialShow: input.isSpecialShow,
      IsPaidPreview: input.isPaidPreview,
      Remarks: input.remarks,
    },
  };
}

/** The price changes of a save: [{ seatCategoryId, before, after }], unpriced = both columns null. */
function priceChanges(before, items) {
  if (!items) return [];
  const blank = { pricePaise: null, price3dPaise: null };
  const old = new Map(before.map((p) => [p.seatCategoryId, p]));
  const next = new Map(items.map((p) => [p.seatCategoryId, p]));
  return [...new Set([...old.keys(), ...next.keys()])]
    .map((id) => ({ seatCategoryId: id, before: old.get(id) || blank, after: next.get(id) || blank }))
    .filter(({ before: a, after: b }) => a.pricePaise !== b.pricePaise || a.price3dPaise !== b.price3dPaise);
}

/** Typing or changing a price needs Pricing:edit as well, also in the same form (D105). */
async function priceProblems(ctx, input, before, changes) {
  if (!changes.length) return [];
  if (!(ctx.permissions?.[MODULES.Pricing] || []).includes(ACTIONS.edit))
    throw new ForbiddenError('You may save the show, but not change its prices.');
  return addedInactive(
    ctx,
    'SeatCategory',
    input.prices,
    'seatCategoryId',
    before.map((p) => p.seatCategoryId),
    (i) => `body.prices.${i}.seatCategoryId`,
    { tenant: true },
  );
}

async function savePrices(ctx, showId, changes) {
  if (!changes.length) return;
  await m().ShowPrice.destroy({
    where: withTenant(ctx, {
      ShowId: showId,
      SeatCategoryId: { [Op.in]: changes.map((c) => c.seatCategoryId) },
    }),
  });
  const priced = changes.filter((c) => c.after.pricePaise !== null || c.after.price3dPaise !== null);
  if (priced.length)
    await m().ShowPrice.bulkCreate(
      priced.map((c) => ({
        TenantId: ctx.tenantId,
        ShowId: showId,
        SeatCategoryId: c.seatCategoryId,
        PricePaise: c.after.pricePaise,
        Price3dPaise: c.after.price3dPaise,
        CreatedBy: ctx.userId,
        UpdatedBy: ctx.userId,
      })),
    );
  const at = new Date();
  await m().PriceHistory.bulkCreate(
    changes.map((c) => ({
      TenantId: ctx.tenantId,
      ShowId: showId,
      SeatCategoryId: c.seatCategoryId,
      OldPricePaise: c.before.pricePaise,
      NewPricePaise: c.after.pricePaise,
      OldPrice3dPaise: c.before.price3dPaise,
      NewPrice3dPaise: c.after.price3dPaise,
      Source: PRICE_SOURCE.MANUAL,
      ChangedByUserId: ctx.userId,
      ChangedAtUtc: at,
    })),
  );
}

async function saveChannels(ctx, showId, wanted) {
  await m().ShowSalesChannel.destroy({ where: withTenant(ctx, { ShowId: showId }) });
  if (wanted.length)
    await m().ShowSalesChannel.bulkCreate(
      wanted.map((w) => ({
        TenantId: ctx.tenantId,
        ShowId: showId,
        SalesChannelId: w.salesChannelId,
        IsOpen: w.isOpen,
        CreatedBy: ctx.userId,
        UpdatedBy: ctx.userId,
      })),
    );
}

/** Everything both saves check, under the screen lock. */
async function prepare(ctx, input, existing) {
  const { clock, problems, values } = await resolve(ctx, input, existing);
  const channels = await rules.channelsOf(
    ctx,
    values.MovieId,
    existing ? await storedChannels(ctx, existing.Id) : new Map(),
  );
  const { wanted, problems: channelProblems } = rules.chooseChannels(input, channels, {
    isNew: !existing,
    filmChanged: Boolean(existing && existing.MovieId !== values.MovieId),
  });
  const before = existing ? await loadPrices(ctx, existing.Id) : [];
  const changes = priceChanges(before, input.prices);
  problems.push(...channelProblems, ...(await priceProblems(ctx, input, before, changes)));
  if (problems.length) throw invalid(problems.slice(0, 100));
  await rules.assertNoOverlap(ctx, { id: existing?.Id, ...values });
  return { clock, values, wanted, changes };
}

// A save holds the cinema and then the film while the film's own tabs take them the other way round, so SQL
// Server may pick it as a deadlock victim: it simply runs again.
const save = (ctx, fn) => withDeadlockRetry(() => withTransaction(ctx, fn));

function create(ctx, input) {
  return save(ctx, async () => {
    await findScreen(ctx, input.screenId);
    await lockScreens(ctx, [input.screenId]);
    const { clock, values, wanted, changes } = await prepare(ctx, input, null);
    const row = await m().Show.create({
      ...values,
      TenantId: ctx.tenantId,
      Status: SHOW_STATUS.DRAFT,
      CreatedBy: ctx.userId,
      UpdatedBy: ctx.userId,
    });
    await savePrices(ctx, row.Id, changes);
    await saveChannels(ctx, row.Id, wanted);
    const after = await detailOf(ctx, row.Id, clock);
    await audit(ctx, { action: 'SHOW_CREATED', entity: 'Show', entityId: row.Id, after });
    return after;
  });
}

function update(ctx, id, { rowVersion, ...input }) {
  return save(ctx, async () => {
    const seen = await findShow(ctx, id, ['Id', 'ScreenId']);
    if (input.screenId !== seen.ScreenId) await findScreen(ctx, input.screenId);
    await lockScreens(ctx, [seen.ScreenId, input.screenId]);
    // Read again under the lock. A show moved to a third screen meanwhile has a new version: 409.
    const existing = await findShow(ctx, id);
    if (rowVersionB64(existing) !== rowVersion) throw staleWrite();
    if (existing.Status !== SHOW_STATUS.DRAFT)
      throw new ConflictError(CODES.CONFLICT, 'Only a draft show can be changed.', { reason: 'NOT_DRAFT' });
    const before = await detailOf(ctx, id);
    const { clock, values, wanted, changes } = await prepare(ctx, input, existing);
    const [n] = await m().Show.update(
      { ...values, UpdatedBy: ctx.userId },
      {
        where: withTenant(ctx, {
          Id: id,
          Status: SHOW_STATUS.DRAFT,
          RowVersion: Buffer.from(rowVersion, 'base64'),
        }),
        fields: [...Object.keys(values), 'UpdatedBy', 'UpdatedAtUtc'],
      },
    );
    if (n !== 1) throw staleWrite();
    await savePrices(ctx, id, changes);
    await saveChannels(ctx, id, wanted);
    const after = await detailOf(ctx, id, clock);
    await audit(ctx, { action: 'SHOW_UPDATED', entity: 'Show', entityId: id, before, after });
    return after;
  });
}

function priceHistory(ctx, id, { cursor, pageSize }) {
  return withTransaction(ctx, async () => {
    await findShow(ctx, id, ['Id']);
    const where = { ShowId: id };
    if (cursor)
      where[Op.or] = [
        { ChangedAtUtc: { [Op.lt]: cursor.at } },
        { ChangedAtUtc: cursor.at, Id: { [Op.lt]: cursor.id } },
      ];
    const found = await m().PriceHistory.findAll({
      where: withTenant(ctx, where),
      attributes: [
        'Id',
        'SeatCategoryId',
        'OldPricePaise',
        'NewPricePaise',
        'OldPrice3dPaise',
        'NewPrice3dPaise',
        'Source',
        'ChangedByUserId',
        'ChangedAtUtc',
      ],
      order: [
        ['ChangedAtUtc', 'DESC'],
        ['Id', 'DESC'],
      ],
      limit: pageSize + 1,
    });
    const rows = found.slice(0, pageSize);
    const last = rows.at(-1);
    return {
      items: rows.map((r) => ({
        id: Number(r.Id),
        seatCategoryId: r.SeatCategoryId,
        oldPricePaise: paise(r.OldPricePaise),
        newPricePaise: paise(r.NewPricePaise),
        oldPrice3dPaise: paise(r.OldPrice3dPaise),
        newPrice3dPaise: paise(r.NewPrice3dPaise),
        source: r.Source,
        changedByUserId: r.ChangedByUserId ?? null,
        changedAtUtc: isoOrNull(r.ChangedAtUtc),
      })),
      pageSize,
      nextCursor: found.length > pageSize ? encodeCursor({ at: last.ChangedAtUtc, id: last.Id }) : null,
    };
  });
}

module.exports = { list, get, create, update, priceHistory };
