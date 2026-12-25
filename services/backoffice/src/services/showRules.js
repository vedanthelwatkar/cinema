'use strict';
// What a show may be (docs/backoffice.md → Scheduling): the checks behind saving one and copying many. What
// they need is read first, for all the shows at once; the checks themselves are plain functions that return
// 400 details. The caller holds the screen lock and one open transaction, so the queries run one after the
// other (A32).
const { withTenant, getModels, Op, LOCK } = require('@cbp/db');
const { ConflictError, CODES } = require('@cbp/common/errors');
const { isoDay, isoOrNull, addDays } = require('@cbp/common/time');
const { SHOW_STATUS } = require('@cbp/common/constants');
const { sellsTickets, maySellFilm } = require('@cbp/common/salesChannels');

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// Furthest a show may be planned ahead, as for layout versions.
const MAX_AHEAD_DAYS = 730;

const detail = (field, message, type = 'ref.invalid') => ({ path: `body.${field}`, message, type });
const addMinutes = (date, n) => new Date(date.getTime() + n * MINUTE_MS);

/**
 * What the choices of some shows are checked against: a fixed number of queries for any number of shows.
 * LOCK.HOLD: a film can't be deactivated until the shows are saved.
 * @param {object[]} inputs show bodies
 */
async function loadRefs(ctx, inputs) {
  const m = getModels();
  const ids = (key) => ({ [Op.in]: [...new Set(inputs.map((i) => i[key]).filter((v) => v))] });
  const MovieId = ids('movieId');
  const films = await m.Movie.findAll({
    where: withTenant(ctx, { Id: MovieId, IsActive: true }),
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
  /** (parent, ref) → is it linked? */
  const links = async (model, parent, ref, where) => {
    if (!where[ref][Op.in].length) return () => false;
    const rows = await m[model].findAll({ where: withTenant(ctx, where), attributes: [parent, ref] });
    const pairs = new Set(rows.map((r) => `${r[parent]}:${r[ref]}`));
    return (a, b) => pairs.has(`${a}:${b}`);
  };
  const MovieFormatId = ids('movieFormatId');
  const filmLanguage = await links('MovieLanguage', 'MovieId', 'LanguageId', {
    MovieId,
    LanguageId: ids('languageId'),
  });
  const filmFormat = await links('MovieVideoFormat', 'MovieId', 'MovieFormatId', { MovieId, MovieFormatId });
  const screenFormat = await links('ScreenFormat', 'ScreenId', 'MovieFormatId', {
    ScreenId: ids('screenId'),
    MovieFormatId,
  });
  const filmSound = await links('MovieSoundFormat', 'MovieId', 'SoundFormatId', {
    MovieId,
    SoundFormatId: ids('soundFormatId'),
  });
  const Id = ids('censorRatingId');
  const ratings = Id[Op.in].length
    ? await m.CensorRating.findAll({ where: { Id, IsActive: true }, attributes: ['Id'] })
    : [];
  return {
    films: new Map(films.map((x) => [x.Id, x])),
    ratings: new Set(ratings.map((r) => r.Id)),
    filmLanguage,
    filmFormat,
    screenFormat,
    filmSound,
  };
}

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
function choiceProblems(input, film, refs, ownRatingId) {
  const { movieId, movieFormatId, soundFormatId, censorRatingId } = input;
  const out = [];
  if (!refs.filmLanguage(movieId, input.languageId))
    out.push(detail('languageId', 'is not a language of this film'));
  if (!refs.filmFormat(movieId, movieFormatId))
    out.push(detail('movieFormatId', 'is not a format of this film'));
  else if (!refs.screenFormat(input.screenId, movieFormatId))
    out.push(detail('movieFormatId', 'is not supported by this screen'));
  if (soundFormatId !== null && !refs.filmSound(movieId, soundFormatId))
    out.push(detail('soundFormatId', 'is not a sound format of this film'));
  if (
    censorRatingId !== undefined &&
    ![film.CensorRatingId, ownRatingId].includes(censorRatingId) &&
    !refs.ratings.has(censorRatingId)
  )
    out.push(detail('censorRatingId', 'does not exist or is inactive'));
  return out;
}

/** On or after the film's release date, unless it is a paid preview. */
function releaseProblems({ businessDate, isPaidPreview }, film) {
  const released = isoDay(film.ReleaseDate);
  if (isPaidPreview || businessDate >= released) return [];
  const message = `is before the film's release (${released}); only a paid preview may be`;
  return [detail('businessDate', message, 'date.min')];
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
  problems.push(...releaseProblems(input, film));
  // Booking may close after the start, but always opens before it.
  const last = addMinutes(start, Math.min(0, input.bookingClosesMinutes));
  if (input.bookingOpensAtUtc && new Date(input.bookingOpensAtUtc) >= last)
    problems.push(
      detail('bookingOpensAtUtc', 'must be before the start and before booking closes', 'date.max'),
    );
  return { start, problems };
}

/**
 * The columns of a show from its input, with the 400 details of everything that is wrong with it.
 * @param {object|null} existing the draft being changed
 * @param {{ screen, film, refs, clock, intervalMinutes: number }} facts read under the screen lock
 */
function showFrom(input, existing, { screen, film, refs, clock, intervalMinutes }) {
  // Copied from the film when the film is chosen; a film edited later doesn't move a saved show.
  const same = existing && existing.MovieId === film.Id ? existing : null;
  const { DurationMinutes } = same || film;
  const EndCreditMinutes =
    input.endCreditMinutes === undefined ? (same || film).EndCreditMinutes : input.endCreditMinutes;

  const problems = choiceProblems(input, film, refs, same?.CensorRatingId);
  const { start, problems: startProblems } = startOf(input, film, clock, existing?.StartsAtUtc);
  problems.push(...startProblems);
  if (intervalMinutes >= DurationMinutes)
    problems.push(detail('intervalMinutes', 'must be shorter than the film', 'number.less'));
  if ((EndCreditMinutes ?? 0) >= DurationMinutes)
    problems.push(detail('endCreditMinutes', 'must be shorter than the film', 'number.less'));

  return {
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
      EndsAtUtc: start && addMinutes(start, input.trailerMinutes + DurationMinutes + intervalMinutes),
      DurationMinutes,
      IntervalMinutes: intervalMinutes,
      EndCreditMinutes: EndCreditMinutes ?? null,
      TrailerMinutes: input.trailerMinutes,
      CleaningMinutes:
        existing && existing.ScreenId === screen.Id ? existing.CleaningMinutes : screen.CleaningMinutes,
      BookingOpensAtUtc: input.bookingOpensAtUtc ? new Date(input.bookingOpensAtUtc) : null,
      BookingClosesMinutes: input.bookingClosesMinutes,
      IsSpecialShow: input.isSpecialShow,
      IsPaidPreview: input.isPaidPreview,
      Remarks: input.remarks,
    },
  };
}

const busyUntil = (show) => addMinutes(show.EndsAtUtc, show.CleaningMinutes);

/** Every show that isn't cancelled and could be in the way of one of these: one query. */
function loadNearby(ctx, shows) {
  const times = shows.map((s) => s.StartsAtUtc.getTime());
  return getModels().Show.findAll({
    where: withTenant(ctx, {
      ScreenId: { [Op.in]: [...new Set(shows.map((s) => s.ScreenId))] },
      Status: { [Op.ne]: SHOW_STATUS.CANCELLED },
      // No show with its cleaning is a day long (CK_Show_Minutes), so this is the whole neighbourhood.
      StartsAtUtc: {
        [Op.lt]: new Date(Math.max(...shows.map((s) => busyUntil(s).getTime()))),
        [Op.gt]: new Date(Math.min(...times) - DAY_MS),
      },
    }),
    attributes: ['Id', 'ScreenId', 'MovieId', 'StartsAtUtc', 'EndsAtUtc', 'CleaningMinutes'],
    order: [['StartsAtUtc', 'ASC']],
  });
}

/**
 * D91: two shows on a screen that aren't cancelled may not intersect, cleaning included, whatever their
 * business dates. The ones of `nearby` in the way of this show:
 */
const overlapping = (show, nearby) =>
  nearby.filter(
    (s) => s.ScreenId === show.ScreenId && s.StartsAtUtc < busyUntil(show) && busyUntil(s) > show.StartsAtUtc,
  );

/** Shows in the way → their 409. Film titles in one query, whatever the number of shows. */
async function overlapErrors(ctx, hits) {
  const films = await getModels().Movie.findAll({
    where: withTenant(ctx, { Id: { [Op.in]: [...new Set(hits.map((h) => h.MovieId))] } }),
    attributes: ['Id', 'Title'],
  });
  const title = new Map(films.map((x) => [x.Id, x.Title]));
  return (shows) =>
    new ConflictError(CODES.SHOW_OVERLAP, 'Another show is on this screen at that time.', {
      shows: shows.map((h) => ({
        id: h.Id,
        movieTitle: title.get(h.MovieId),
        startsAtUtc: isoOrNull(h.StartsAtUtc),
        endsAtUtc: isoOrNull(h.EndsAtUtc),
        cleaningMinutes: h.CleaningMinutes,
      })),
    });
}

/** 409 when the show overlaps another. The caller holds the screen lock, so nothing is saved in between. */
async function assertNoOverlap(ctx, { id = null, ...show }) {
  const nearby = await loadNearby(ctx, [show]);
  const hits = overlapping(
    show,
    nearby.filter((s) => s.Id !== id),
  );
  if (hits.length) throw (await overlapErrors(ctx, hits))(hits);
}

/** The company's sales channels, and which of them these films may not be sold on (no row = allowed). */
async function loadChannels(ctx, movieIds) {
  const m = getModels();
  const channels = await m.SalesChannel.findAll({
    where: withTenant(ctx, {}),
    attributes: ['Id', 'Name', 'Code', 'ChannelType', 'IsActive', 'AllowedModules'],
    order: [['Name', 'ASC']],
  });
  const refused = await m.MovieSalesChannel.findAll({
    where: withTenant(ctx, { MovieId: { [Op.in]: [...new Set(movieIds)] }, IsAllowed: false }),
    attributes: ['MovieId', 'SalesChannelId'],
  });
  return { channels, refused: new Set(refused.map((r) => `${r.MovieId}:${r.SalesChannelId}`)) };
}

/**
 * The channels a show can be sold on, with its own choice: active channels that sell tickets, plus any the
 * show has a row for. isAvailable = it may be opened (the film is allowed on it too; no row = allowed).
 * @param {Map<number, boolean>} stored SalesChannelId → IsOpen
 */
function channelsFrom({ channels, refused }, movieId, stored) {
  return channels.flatMap((c) => {
    if (!sellsTickets(c) && !stored.has(c.Id)) return [];
    return [
      {
        salesChannelId: c.Id,
        name: c.Name,
        code: c.Code,
        channelType: c.ChannelType,
        isAvailable: maySellFilm(c, refused.has(`${movieId}:${c.Id}`)),
        isOpen: stored.get(c.Id) ?? false,
      },
    ];
  });
}

const channelsOf = async (ctx, movieId, stored) =>
  channelsFrom(await loadChannels(ctx, [movieId]), movieId, stored);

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
  detail,
  loadRefs,
  filmInterval,
  choiceProblems,
  releaseProblems,
  showFrom,
  loadNearby,
  overlapping,
  overlapErrors,
  assertNoOverlap,
  loadChannels,
  channelsFrom,
  channelsOf,
  chooseChannels,
};
