'use strict';
// Copying shows (docs/backoffice.md → Scheduling → Copying, D105).
//   POST /shows/copy        some shows to other dates, screens or another time
//   POST /shows/copy-days   all shows of a cinema (or some screens) of one business date to other dates
// The shows to copy are read once. Then every target date is one transaction: screen locks, read again what the
// rules need, check, insert in bulk. A copy that breaks a rule is skipped with the error adding it by hand
// would give; it never refuses the others.
const {
  withTransaction,
  withDeadlockRetry,
  withTenant,
  cinemaScope,
  inCinemaScope,
  getModels,
  Op,
  LOCK,
} = require('@cbp/db');
const { AppError, invalid } = require('@cbp/common/errors');
const { audit } = require('@cbp/common/audit');
const { SHOW_STATUS, PRICE_SOURCE } = require('@cbp/common/constants');
const { MAX_COPIES } = require('../validators/shows.validators');
const { clockOfCinema } = require('./cinemaClock');
const { lockScreens } = require('./screenLock');
const { startLimit } = require('./batchTime');
const shows = require('./shows.service');
const rules = require('./showRules');

const { detail } = rules;
const m = () => getModels();

const tooMany = () =>
  invalid([detail('dates', `makes more than ${MAX_COPIES} copies in one request`, 'array.max')]);

/** The active screens of these the caller may use, by id. */
async function activeScreens(ctx, ids) {
  const rows = await m().Screen.findAll({
    where: withTenant(ctx, { Id: { [Op.in]: ids }, IsActive: true, ...cinemaScope(ctx, 'CinemaId') }),
    attributes: ['Id', 'CinemaId', 'CleaningMinutes'],
  });
  return new Map(rows.map((s) => [s.Id, s]));
}

async function assertScreens(ctx, cinemaId, screenIds = []) {
  if (!screenIds.length) return;
  const found = await activeScreens(ctx, screenIds);
  const problems = screenIds.flatMap((id, i) => {
    if (!found.has(id)) return [detail(`screenIds.${i}`, 'does not exist or is inactive')];
    return found.get(id).CinemaId === cinemaId ? [] : [detail(`screenIds.${i}`, 'is in another cinema')];
  });
  if (problems.length) throw invalid(problems.slice(0, 100));
}

/**
 * The shows matching `where` (the caller has put the cinema scope in it), by start time, each with its prices
 * and channels. Read under their screens' locks, so the parts belong together.
 */
async function readSources(ctx, where) {
  const find = (attributes) =>
    m().Show.findAll({
      where: withTenant(ctx, where),
      attributes,
      order: [
        ['StartsAtUtc', 'ASC'],
        ['Id', 'ASC'],
      ],
      limit: MAX_COPIES + 1,
    });
  const seen = await find(['Id', 'ScreenId']);
  if (!seen.length) return [];
  await lockScreens(ctx, [...new Set(seen.map((s) => s.ScreenId))]);
  const rows = await find(shows.SHOW_ATTRS);
  const ids = rows.map((r) => r.Id);
  const prices = await shows.pricesByShow(ctx, ids);
  const channels = await shows.channelsByShow(ctx, ids);
  return rows.map((row) => ({ row, prices: prices.get(row.Id), channels: channels.get(row.Id) }));
}

/** The body that would add this show by hand, without its date and screen. */
const inputOf = (row, time) => ({
  movieId: row.MovieId,
  languageId: row.LanguageId,
  movieFormatId: row.MovieFormatId,
  soundFormatId: row.SoundFormatId ?? null,
  censorRatingId: row.CensorRatingId,
  time,
  intervalMinutes: row.IntervalMinutes,
  endCreditMinutes: row.EndCreditMinutes ?? null,
  trailerMinutes: row.TrailerMinutes,
  bookingClosesMinutesBefore: row.BookingClosesMinutesBefore,
  isSpecialShow: Boolean(row.IsSpecialShow),
  isPaidPreview: Boolean(row.IsPaidPreview),
  remarks: row.Remarks ?? null,
});

/** Online sales of a copy open as long before its start as they did for the source. */
function bookingOpens(row, input, clock) {
  const start = row.BookingOpensAtUtc && clock.toUtc(input);
  return start ? new Date(start.getTime() - (row.StartsAtUtc - row.BookingOpensAtUtc)) : null;
}

/** Prices by seat category, without the categories that are inactive now. No Pricing:edit: nothing is decided. */
async function copyPrices(ctx, made) {
  const Id = { [Op.in]: [...new Set(made.flatMap((c) => c.source.prices.map((p) => p.seatCategoryId)))] };
  if (!Id[Op.in].length) return;
  const rows = await m().SeatCategory.findAll({
    where: withTenant(ctx, { Id, IsActive: true }),
    attributes: ['Id'],
    ...LOCK.HOLD,
  });
  const active = new Set(rows.map((r) => r.Id));
  const changes = made.flatMap((c) =>
    shows
      .priceChanges(
        [],
        c.source.prices.filter((p) => active.has(p.seatCategoryId)),
      )
      .map((change) => ({ showId: c.values.Id, ...change })),
  );
  await shows.insertPrices(ctx, changes, PRICE_SOURCE.COPY);
}

/** Every channel the film may be sold on now, open where the source has it open. */
async function copyChannels(ctx, made) {
  const loaded = await rules.loadChannels(
    ctx,
    made.map((c) => c.values.MovieId),
  );
  await shows.insertChannels(
    ctx,
    made.flatMap((c) =>
      rules
        .channelsFrom(loaded, c.values.MovieId, c.source.channels)
        .filter((ch) => ch.isAvailable)
        .map((ch) => ({ showId: c.values.Id, salesChannelId: ch.salesChannelId, isOpen: ch.isOpen })),
    ),
  );
}

/** Insert the shows and give each its new id: on a screen no two shows start together, so that finds them. */
async function insertShows(ctx, made) {
  await m().Show.bulkCreate(
    made.map((c) => ({
      ...c.values,
      TenantId: ctx.tenantId,
      Status: SHOW_STATUS.DRAFT,
      CreatedBy: ctx.userId,
      UpdatedBy: ctx.userId,
    })),
  );
  const key = (s) => `${s.ScreenId}:${s.StartsAtUtc.getTime()}`;
  const saved = await rules.loadNearby(
    ctx,
    made.map((c) => c.values),
  );
  const ids = new Map(saved.map((s) => [key(s), s.Id]));
  for (const c of made) c.values.Id = ids.get(key(c.values));
}

/**
 * All copies of one business date, in one transaction and a fixed number of queries.
 * @param {{ source: object, screenId: number, time: string }[]} wanted
 * @returns {Promise<{ id: number|null, error: AppError|null }[]>} one per wanted copy, in its order
 */
async function copyToDate(ctx, cinemaId, businessDate, wanted) {
  const screenIds = [...new Set(wanted.map((w) => w.screenId))];
  await lockScreens(ctx, screenIds);
  const screens = await activeScreens(ctx, screenIds);
  const clock = await shows.holdCinema(ctx, cinemaId);
  if (!clock) throw invalid([detail('screenId', 'is in an inactive cinema')]);
  const inputs = wanted.map((w) => ({
    ...inputOf(w.source.row, w.time),
    businessDate,
    screenId: w.screenId,
  }));
  const refs = await rules.loadRefs(ctx, inputs);

  const copies = wanted.map(({ source }, i) => {
    const input = inputs[i];
    const screen = screens.get(input.screenId);
    const film = refs.films.get(input.movieId);
    if (!screen) return { error: invalid([detail('screenId', 'does not exist or is inactive')]) };
    if (!film) return { error: invalid([detail('movieId', 'does not exist or is inactive')]) };
    input.bookingOpensAtUtc = bookingOpens(source.row, input, clock);
    const { problems, values } = rules.showFrom(input, null, {
      screen,
      film,
      refs,
      clock,
      intervalMinutes: input.intervalMinutes,
    });
    return problems.length ? { error: invalid(problems) } : { source, values };
  });

  const valid = copies.filter((c) => c.values);
  // The shows already there and the copies made so far.
  const taken = valid.length
    ? await rules.loadNearby(
        ctx,
        valid.map((c) => c.values),
      )
    : [];
  for (const c of valid) {
    c.hits = rules.overlapping(c.values, taken);
    if (!c.hits.length) taken.push(c.values);
  }
  const made = valid.filter((c) => !c.hits.length);
  if (made.length) {
    await insertShows(ctx, made);
    await copyPrices(ctx, made);
    await copyChannels(ctx, made);
    const newIds = {};
    for (const c of made) (newIds[c.source.row.Id] ??= []).push(c.values.Id);
    await audit(ctx, {
      action: 'SHOWS_COPIED',
      entity: 'Cinema',
      entityId: cinemaId,
      // source show id → the ids of its copies
      after: { businessDate, copies: newIds },
    });
  }
  const clashes = valid.filter((c) => c.hits.length);
  if (clashes.length) {
    const errorOf = await rules.overlapErrors(
      ctx,
      clashes.flatMap((c) => c.hits),
    );
    for (const c of clashes) c.error = errorOf(c.hits);
  }
  return copies.map((c) => ({ id: c.error ? null : c.values.Id, error: c.error || null }));
}

/** Every date in its own transaction: one that is refused or busy doesn't undo the others. */
async function copyAll(ctx, cinemaId, dates, wanted) {
  const mayStart = startLimit();
  const items = [];
  for (const businessDate of dates) {
    let results;
    try {
      mayStart();
      results = await withDeadlockRetry(() =>
        withTransaction(ctx, () => copyToDate(ctx, cinemaId, businessDate, wanted)),
      );
    } catch (error) {
      // A real fault is a 500; the dates before it stay copied, and the schedule shows them.
      if (!(error instanceof AppError)) throw error;
      results = wanted.map(() => ({ id: null, error }));
    }
    wanted.forEach(({ source, screenId, time }, i) => {
      const { id, error } = results[i];
      items.push({
        sourceShowId: source.row.Id,
        businessDate,
        screenId,
        time,
        id,
        error: error && { code: error.code, message: error.message, details: error.details ?? null },
      });
    });
  }
  return { items };
}

/** The transaction that reads what to copy; `fn` returns { cinemaId, wanted }. */
const plan = (ctx, fn) => withDeadlockRetry(() => withTransaction(ctx, fn));

async function copy(ctx, { showIds, dates, screenIds, time }) {
  if (time && showIds.length > 1)
    throw invalid([detail('time', 'can only be given when one show is copied', 'any.invalid')]);
  if (showIds.length * dates.length * (screenIds?.length ?? 1) > MAX_COPIES) throw tooMany();
  const { cinemaId, wanted } = await plan(ctx, async () => {
    const sources = await readSources(ctx, { Id: { [Op.in]: showIds }, ...cinemaScope(ctx, 'CinemaId') });
    const cinemaOf = new Map(sources.map(({ row }) => [row.Id, row.CinemaId]));
    const home = cinemaOf.get(showIds.find((id) => cinemaOf.has(id)));
    const problems = showIds.flatMap((id, i) => {
      if (!cinemaOf.has(id)) return [detail(`showIds.${i}`, 'does not exist')];
      return cinemaOf.get(id) === home ? [] : [detail(`showIds.${i}`, 'is in another cinema')];
    });
    if (problems.length) throw invalid(problems.slice(0, 100));
    await assertScreens(ctx, home, screenIds);
    const clock = await clockOfCinema(ctx, home);
    return {
      cinemaId: home,
      wanted: sources.flatMap((source) =>
        (screenIds ?? [source.row.ScreenId]).map((screenId) => ({
          source,
          screenId,
          time: time ?? clock.timeOf(source.row.StartsAtUtc),
        })),
      ),
    };
  });
  return copyAll(ctx, cinemaId, dates, wanted);
}

async function copyDays(ctx, { cinemaId, fromDate, dates, screenIds }) {
  const wanted = await plan(ctx, async () => {
    const cinema = await m().Cinema.findOne({
      where: withTenant(ctx, { Id: cinemaId, IsActive: true }),
      attributes: ['Id'],
    });
    if (!cinema || !inCinemaScope(ctx, cinemaId))
      throw invalid([detail('cinemaId', 'does not exist or is inactive')]);
    await assertScreens(ctx, cinemaId, screenIds);
    const sources = await readSources(ctx, {
      CinemaId: cinemaId,
      BusinessDate: fromDate,
      Status: { [Op.ne]: SHOW_STATUS.CANCELLED },
      ...(screenIds ? { ScreenId: { [Op.in]: screenIds } } : {}),
    });
    if (sources.length * dates.length > MAX_COPIES) throw tooMany();
    const clock = await clockOfCinema(ctx, cinemaId);
    return sources.map((source) => ({
      source,
      screenId: source.row.ScreenId,
      time: clock.timeOf(source.row.StartsAtUtc),
    }));
  });
  return wanted.length ? copyAll(ctx, cinemaId, dates, wanted) : { items: [] };
}

module.exports = { copy, copyDays };
