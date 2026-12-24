'use strict';
// What a show may be (docs/backoffice.md → Scheduling): the checks behind saving one. Each reads what it
// needs once and returns 400 details; the caller holds the screen lock and one open transaction, so the
// queries run one after the other (A32).
const { withTenant, getModels, Op, LOCK } = require('@cbp/db');
const { ConflictError, CODES } = require('@cbp/common/errors');
const { isoDay, isoOrNull, addDays } = require('@cbp/common/time');
const { SHOW_STATUS, SALES_MODULES } = require('@cbp/common/constants');

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// Furthest a show may be planned ahead, as for layout versions.
const MAX_AHEAD_DAYS = 730;

const detail = (field, message, type = 'ref.invalid') => ({ path: `body.${field}`, message, type });
const addMinutes = (date, n) => new Date(date.getTime() + n * MINUTE_MS);

/** The film as a show needs it. LOCK.HOLD: it can't be deactivated until the show is saved. */
const loadFilm = (ctx, movieId) =>
  getModels().Movie.findOne({
    where: withTenant(ctx, { Id: movieId, IsActive: true }),
    attributes: [
      'Id',
      'DurationMinutes',
      'IntervalMinutes',
      'EndCreditMinutes',
      'CensorRatingId',
      'ReleaseDate',
    ],
    ...LOCK.HOLD,
  });

/** The film's interval at this cinema: its own when it has one, else the film's. */
async function filmInterval(ctx, film, cinemaId) {
  const own = await getModels().MovieCinemaSetting.findOne({
    where: withTenant(ctx, { MovieId: film.Id, CinemaId: cinemaId }),
    attributes: ['IntervalMinutes'],
  });
  return own ? own.IntervalMinutes : film.IntervalMinutes;
}

/**
 * Language, format, sound and rating against the film and the screen.
 * @param {number} ownRatingId the rating it has already (the film's, or the show's own): may be inactive by now
 */
async function choiceProblems(ctx, input, film, ownRatingId) {
  const m = getModels();
  const linked = (model, where) => m[model].findOne({ where: withTenant(ctx, where), attributes: ['Id'] });
  const { movieId: MovieId, movieFormatId: MovieFormatId } = input;
  const out = [];
  if (!(await linked('MovieLanguage', { MovieId, LanguageId: input.languageId })))
    out.push(detail('languageId', 'is not a language of this film'));
  if (!(await linked('MovieVideoFormat', { MovieId, MovieFormatId })))
    out.push(detail('movieFormatId', 'is not a format of this film'));
  else if (!(await linked('ScreenFormat', { ScreenId: input.screenId, MovieFormatId })))
    out.push(detail('movieFormatId', 'is not supported by this screen'));
  if (
    input.soundFormatId !== null &&
    !(await linked('MovieSoundFormat', { MovieId, SoundFormatId: input.soundFormatId }))
  )
    out.push(detail('soundFormatId', 'is not a sound format of this film'));
  if (
    input.censorRatingId !== undefined &&
    ![film.CensorRatingId, ownRatingId].includes(input.censorRatingId)
  ) {
    const rating = await m.CensorRating.findOne({
      where: { Id: input.censorRatingId, IsActive: true },
      attributes: ['Id'],
    });
    if (!rating) out.push(detail('censorRatingId', 'does not exist or is inactive'));
  }
  return out;
}

/**
 * The start: a real clock time, not in the past, on or after the release date and not years away.
 * @param {ReturnType<import('@cbp/common/time').cinemaClock>} clock
 * @param {Date|null} saved the start the show already has: leaving it alone is never "in the past"
 */
function startOf(input, film, clock, saved) {
  const start = clock.toUtc({ businessDate: input.businessDate, time: input.time });
  if (!start)
    return { problems: [detail('time', 'does not exist on this date: the clocks change', 'time.skipped')] };
  const problems = [];
  const moved = !saved || saved.getTime() !== start.getTime();
  if (moved && start <= new Date()) problems.push(detail('time', 'must be in the future', 'date.min'));
  if (input.businessDate > addDays(clock.today(), MAX_AHEAD_DAYS))
    problems.push(detail('businessDate', 'must be at most two years ahead', 'date.max'));
  const released = isoDay(film.ReleaseDate);
  if (!input.isPaidPreview && input.businessDate < released)
    problems.push(
      detail(
        'businessDate',
        `is before the film's release (${released}); only a paid preview may be`,
        'date.min',
      ),
    );
  if (input.bookingOpensAtUtc && new Date(input.bookingOpensAtUtc) >= start)
    problems.push(detail('bookingOpensAtUtc', 'must be before the show starts', 'date.max'));
  return { start, problems };
}

/**
 * D91: two shows on a screen that aren't cancelled may not intersect, cleaning included, whatever their
 * business dates. The caller holds the screen lock, so nothing is saved between this read and the insert.
 */
async function assertNoOverlap(ctx, { id = null, ScreenId, StartsAtUtc, EndsAtUtc, CleaningMinutes }) {
  const m = getModels();
  const busyUntil = addMinutes(EndsAtUtc, CleaningMinutes);
  const near = await m.Show.findAll({
    where: withTenant(ctx, {
      ScreenId,
      Status: { [Op.ne]: SHOW_STATUS.CANCELLED },
      // No show with its cleaning is a day long (CK_Show_Minutes), so this is the whole neighbourhood.
      StartsAtUtc: { [Op.lt]: busyUntil, [Op.gt]: new Date(StartsAtUtc.getTime() - DAY_MS) },
    }),
    attributes: ['Id', 'MovieId', 'StartsAtUtc', 'EndsAtUtc', 'CleaningMinutes'],
    order: [['StartsAtUtc', 'ASC']],
  });
  const hits = near.filter((s) => s.Id !== id && addMinutes(s.EndsAtUtc, s.CleaningMinutes) > StartsAtUtc);
  if (!hits.length) return;
  const films = await m.Movie.findAll({
    where: withTenant(ctx, { Id: { [Op.in]: [...new Set(hits.map((h) => h.MovieId))] } }),
    attributes: ['Id', 'Title'],
  });
  const title = new Map(films.map((x) => [x.Id, x.Title]));
  throw new ConflictError(CODES.SHOW_OVERLAP, 'Another show is on this screen at that time.', {
    shows: hits.map((h) => ({
      id: h.Id,
      movieTitle: title.get(h.MovieId),
      startsAtUtc: isoOrNull(h.StartsAtUtc),
      endsAtUtc: isoOrNull(h.EndsAtUtc),
      cleaningMinutes: h.CleaningMinutes,
    })),
  });
}

/**
 * The channels a show can be sold on, with its own choice: active channels that sell tickets, plus any the
 * show has a row for. isAvailable = it may be opened (the film is allowed on it too; no row = allowed).
 * @param {Map<number, boolean>} stored SalesChannelId → IsOpen
 */
async function channelsOf(ctx, movieId, stored) {
  const m = getModels();
  const channels = await m.SalesChannel.findAll({
    where: withTenant(ctx, {}),
    attributes: ['Id', 'Name', 'Code', 'ChannelType', 'IsActive', 'AllowedModules'],
    order: [['Name', 'ASC']],
  });
  const refused = await m.MovieSalesChannel.findAll({
    where: withTenant(ctx, { MovieId: movieId, IsAllowed: false }),
    attributes: ['SalesChannelId'],
  });
  const notForFilm = new Set(refused.map((r) => r.SalesChannelId));
  return channels.flatMap((c) => {
    const sells = c.IsActive && JSON.parse(c.AllowedModules).includes(SALES_MODULES.TICKETING);
    if (!sells && !stored.has(c.Id)) return [];
    return [
      {
        salesChannelId: c.Id,
        name: c.Name,
        code: c.Code,
        channelType: c.ChannelType,
        isAvailable: Boolean(sells && !notForFilm.has(c.Id)),
        isOpen: stored.get(c.Id) ?? false,
      },
    ];
  });
}

/**
 * The rows to save for a show's channels, or 400 details. A channel opened by this save must be available;
 * one that was open already may stay, unless the film changed.
 */
function chooseChannels(input, channels, { isNew, filmChanged }) {
  const known = new Map(channels.map((c) => [c.salesChannelId, c]));
  const wanted =
    input.salesChannels ??
    channels.map((c) => ({ salesChannelId: c.salesChannelId, isOpen: isNew ? c.isAvailable : c.isOpen }));
  const problems = wanted.flatMap((w, i) => {
    const at = input.salesChannels ? `salesChannels.${i}.salesChannelId` : 'salesChannels';
    const c = known.get(w.salesChannelId);
    if (!c) return [detail(at, 'does not exist or does not sell tickets')];
    if (!w.isOpen || c.isAvailable || (c.isOpen && !filmChanged)) return [];
    return [detail(at, `${c.name} cannot sell this film`, 'channel.unavailable')];
  });
  return { wanted, problems };
}

module.exports = {
  addMinutes,
  detail,
  loadFilm,
  filmInterval,
  choiceProblems,
  startOf,
  assertNoOverlap,
  channelsOf,
  chooseChannels,
};
