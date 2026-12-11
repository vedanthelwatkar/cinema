'use strict';
// Movie tabs (docs/backoffice.md → Movies): each tab is a whole list saved in one transaction
// against the movie's RowVersion (like company and screen tabs, D37/D42):
//   classification (languages, genres, video formats, sound formats), credits (cast & crew),
//   distributors (+ weekly share terms), media (poster, banner, stills + trailer URL),
//   sales channels (allow/disallow), cinema intervals (per-cinema interval override).
// Every save: CAS the movie first (missing / other tenant → 404 before anything is read), then
// check refs with one batched query per ref type, then replace the rows. Refs added by this save
// must be active; tenant refs are read WITH HOLDLOCK so they can't be deactivated under us
// (D40); refs already on the movie stay even if since deactivated (like screen formats).
const { withTenant, getModels, Op, LOCK, inCinemaScope, cinemaScope } = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { ValidationError } = require('@cbp/common/errors');
const { MOVIE_MEDIA_TYPES } = require('@cbp/common/constants');
const { assertOwnImage } = require('../masters/companyMasters');
const { assertFilesExist, dropUnreferencedAfterCommit } = require('../files');
const { rowVersionOf } = require('../masters/createMasterService');
const { MAX_STILLS } = require('../validators/movies.validators');

const invalid = (details) => new ValidationError('Request validation failed.', details);
const detail = (path, message, type = 'ref.invalid') => ({ path, message, type });

/** @param {ReturnType<import('../masters/createMasterService').createMasterService>} movies */
function createMovieTabs(movies) {
  const m = () => getModels();
  const rvOf = (row) => rowVersionOf(row).toString('base64');
  const movieRv = async (ctx, id) => rvOf(await movies.findById(ctx, id, ['Id', 'RowVersion']));

  /** Ids (of `wanted`) that exist and are active: one query. Tenant models are read with HOLDLOCK. */
  async function activeIds(ctx, modelName, wanted, { tenant }) {
    if (!wanted.length) return new Set();
    const where = { Id: { [Op.in]: wanted }, IsActive: true };
    const rows = await m()[modelName].findAll({
      where: tenant ? withTenant(ctx, where) : where,
      attributes: ['Id'],
      ...(tenant ? LOCK.HOLD : {}),
    });
    return new Set(rows.map((r) => r.Id));
  }

  /** 400 details for items whose `key` was added by this save but isn't an active ref. */
  async function assertAddedActive(ctx, modelName, items, key, before, pathOf, { tenant }) {
    const had = new Set(before);
    const added = [...new Set(items.map((i) => i[key]).filter((id) => !had.has(id)))];
    const ok = await activeIds(ctx, modelName, added, { tenant });
    return items
      .map((it, i) => [it, i])
      .filter(([it]) => !had.has(it[key]) && !ok.has(it[key]))
      .map(([, i]) => detail(pathOf(i), 'does not exist or is inactive'));
  }

  async function replaceRows(ctx, modelName, movieWhere, rows) {
    await m()[modelName].destroy({ where: withTenant(ctx, movieWhere) });
    if (rows.length)
      await m()[modelName].bulkCreate(
        rows.map((r) => ({ ...r, TenantId: ctx.tenantId, CreatedBy: ctx.userId })),
      );
  }

  // ---- classification -------------------------------------------------------------------------

  const LINKS = [
    { key: 'languageIds', model: 'MovieLanguage', column: 'LanguageId', ref: 'Language' },
    { key: 'genreIds', model: 'MovieGenre', column: 'GenreId', ref: 'Genre' },
    { key: 'movieFormatIds', model: 'MovieVideoFormat', column: 'MovieFormatId', ref: 'MovieFormat' },
    { key: 'soundFormatIds', model: 'MovieSoundFormat', column: 'SoundFormatId', ref: 'SoundFormat' },
  ];

  async function loadClassification(ctx, movieId) {
    const out = {};
    for (const l of LINKS) {
      const rows = await m()[l.model].findAll({
        where: withTenant(ctx, { MovieId: movieId }),
        attributes: [l.column],
        order: [
          ['SortOrder', 'ASC'],
          [l.column, 'ASC'],
        ],
      });
      out[l.key] = rows.map((r) => r[l.column]);
    }
    return out;
  }

  function getClassification(ctx, movieId) {
    return movies.read(ctx, async () => ({
      ...(await loadClassification(ctx, movieId)),
      rowVersion: await movieRv(ctx, movieId),
    }));
  }

  function replaceClassification(ctx, movieId, body) {
    return movies.write(ctx, 'classification', async () => {
      const rowVersion = await movies.touch(ctx, movieId, body.rowVersion);
      const before = await loadClassification(ctx, movieId);
      const details = [];
      for (const l of LINKS) {
        const items = body[l.key].map((id) => ({ id }));
        details.push(
          ...(await assertAddedActive(ctx, l.ref, items, 'id', before[l.key], (i) => `body.${l.key}.${i}`, {
            tenant: false,
          })),
        );
      }
      if (details.length) throw invalid(details);
      for (const l of LINKS)
        await replaceRows(
          ctx,
          l.model,
          { MovieId: movieId },
          body[l.key].map((id, i) => ({ MovieId: movieId, [l.column]: id, SortOrder: i })),
        );
      const after = Object.fromEntries(LINKS.map((l) => [l.key, body[l.key]]));
      await audit(ctx, {
        action: 'MOVIE_CLASSIFICATION_REPLACED',
        entity: 'Movie',
        entityId: movieId,
        before,
        after,
      });
      return { ...after, rowVersion };
    });
  }

  // ---- credits ----------------------------------------------------------------------------------

  async function loadCredits(ctx, movieId) {
    const rows = await m().MovieCredit.findAll({
      where: withTenant(ctx, { MovieId: movieId }),
      attributes: ['PersonId', 'CreditType', 'CharacterName', 'SortOrder'],
      order: [
        ['SortOrder', 'ASC'],
        ['Id', 'ASC'],
      ],
    });
    const personIds = [...new Set(rows.map((r) => r.PersonId))];
    const people = personIds.length
      ? await m().Person.findAll({
          where: withTenant(ctx, { Id: { [Op.in]: personIds } }),
          attributes: ['Id', 'Name', 'PhotoPath'],
        })
      : [];
    const byId = new Map(people.map((p) => [p.Id, p]));
    return rows.map((r) => ({
      personId: r.PersonId,
      personName: byId.get(r.PersonId) ? byId.get(r.PersonId).Name : null,
      photoPath: byId.get(r.PersonId) ? byId.get(r.PersonId).PhotoPath : null,
      creditType: r.CreditType,
      characterName: r.CharacterName ?? null,
      sortOrder: r.SortOrder,
    }));
  }

  function getCredits(ctx, movieId) {
    return movies.read(ctx, async () => ({
      items: await loadCredits(ctx, movieId),
      rowVersion: await movieRv(ctx, movieId),
    }));
  }

  function replaceCredits(ctx, movieId, { rowVersion: rv, items }) {
    return movies.write(ctx, 'credits', async () => {
      const rowVersion = await movies.touch(ctx, movieId, rv);
      const before = await loadCredits(ctx, movieId);
      const details = await assertAddedActive(
        ctx,
        'Person',
        items,
        'personId',
        before.map((c) => c.personId),
        (i) => `body.items.${i}.personId`,
        { tenant: true },
      );
      if (details.length) throw invalid(details);
      await replaceRows(
        ctx,
        'MovieCredit',
        { MovieId: movieId },
        items.map((c) => ({
          MovieId: movieId,
          PersonId: c.personId,
          CreditType: c.creditType,
          CharacterName: c.characterName,
          SortOrder: c.sortOrder,
        })),
      );
      const after = await loadCredits(ctx, movieId);
      await audit(ctx, {
        action: 'MOVIE_CREDITS_REPLACED',
        entity: 'Movie',
        entityId: movieId,
        before: before.map(({ personName, photoPath, ...c }) => c), // eslint-disable-line no-unused-vars
        after: after.map(({ personName, photoPath, ...c }) => c), // eslint-disable-line no-unused-vars
      });
      return { items: after, rowVersion };
    });
  }

  // ---- distributors & share ---------------------------------------------------------------------

  const dateOf = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));

  async function loadDistributors(ctx, movieId) {
    const rows = await m().MovieDistributor.findAll({
      where: withTenant(ctx, { MovieId: movieId }),
      attributes: ['Id', 'DistributorId', 'FilmTerritoryId', 'FromDate', 'ToDate'],
      order: [
        ['FilmTerritoryId', 'ASC'],
        ['FromDate', 'ASC'],
      ],
    });
    if (!rows.length) return [];
    const ids = rows.map((r) => r.Id);
    // Sequential: a transaction owns one connection, which runs one query at a time (A32).
    const terms = await m().MovieShareTerm.findAll({
      where: withTenant(ctx, { MovieDistributorId: { [Op.in]: ids } }),
      attributes: ['MovieDistributorId', 'WeekNo', 'ShareBp'],
      order: [['WeekNo', 'ASC']],
    });
    const dists = await m().Distributor.findAll({
      where: withTenant(ctx, { Id: { [Op.in]: [...new Set(rows.map((r) => r.DistributorId))] } }),
      attributes: ['Id', 'Name'],
    });
    const territories = await m().FilmTerritory.findAll({
      where: withTenant(ctx, { Id: { [Op.in]: [...new Set(rows.map((r) => r.FilmTerritoryId))] } }),
      attributes: ['Id', 'Name'],
    });
    const name = (list) => new Map(list.map((x) => [x.Id, x.Name]));
    const dName = name(dists);
    const tName = name(territories);
    return rows.map((r) => ({
      distributorId: r.DistributorId,
      distributorName: dName.get(r.DistributorId) ?? null,
      filmTerritoryId: r.FilmTerritoryId,
      filmTerritoryName: tName.get(r.FilmTerritoryId) ?? null,
      fromDate: dateOf(r.FromDate),
      toDate: dateOf(r.ToDate),
      shares: terms
        .filter((t) => t.MovieDistributorId === r.Id)
        .map((t) => ({ weekNo: t.WeekNo, shareBp: t.ShareBp })),
    }));
  }

  /** Periods of one territory may not overlap (an open-ended period runs forever). */
  function overlapDetails(items) {
    const details = [];
    const byTerritory = new Map();
    items.forEach((it, i) => {
      const list = byTerritory.get(it.filmTerritoryId) || [];
      list.push([it, i]);
      byTerritory.set(it.filmTerritoryId, list);
    });
    for (const list of byTerritory.values()) {
      list.sort(([a], [b]) => (a.fromDate < b.fromDate ? -1 : a.fromDate > b.fromDate ? 1 : 0));
      for (let k = 1; k < list.length; k++) {
        const [prev] = list[k - 1];
        const [cur, i] = list[k];
        if (prev.toDate === null || prev.toDate >= cur.fromDate)
          details.push(
            detail(
              `body.items.${i}.fromDate`,
              'overlaps another period for the same film territory',
              'period.overlap',
            ),
          );
      }
    }
    return details;
  }

  function getDistributors(ctx, movieId) {
    return movies.read(ctx, async () => ({
      items: await loadDistributors(ctx, movieId),
      rowVersion: await movieRv(ctx, movieId),
    }));
  }

  function replaceDistributors(ctx, movieId, { rowVersion: rv, items }) {
    return movies.write(ctx, 'distributors', async () => {
      const rowVersion = await movies.touch(ctx, movieId, rv);
      const before = await loadDistributors(ctx, movieId);
      const details = [
        ...overlapDetails(items),
        ...(await assertAddedActive(
          ctx,
          'Distributor',
          items,
          'distributorId',
          before.map((d) => d.distributorId),
          (i) => `body.items.${i}.distributorId`,
          { tenant: true },
        )),
        ...(await assertAddedActive(
          ctx,
          'FilmTerritory',
          items,
          'filmTerritoryId',
          before.map((d) => d.filmTerritoryId),
          (i) => `body.items.${i}.filmTerritoryId`,
          { tenant: true },
        )),
      ];
      if (details.length) throw invalid(details);

      // Share terms first (they reference the distributor rows), then the rows themselves.
      const old = await m().MovieDistributor.findAll({
        where: withTenant(ctx, { MovieId: movieId }),
        attributes: ['Id'],
      });
      if (old.length)
        await m().MovieShareTerm.destroy({
          where: withTenant(ctx, { MovieDistributorId: { [Op.in]: old.map((r) => r.Id) } }),
        });
      await replaceRows(
        ctx,
        'MovieDistributor',
        { MovieId: movieId },
        items.map((d) => ({
          MovieId: movieId,
          DistributorId: d.distributorId,
          FilmTerritoryId: d.filmTerritoryId,
          FromDate: d.fromDate,
          ToDate: d.toDate,
        })),
      );
      if (items.length) {
        // New ids by the unique key (movie, territory, from date): one read, no per-row insert.
        const created = await m().MovieDistributor.findAll({
          where: withTenant(ctx, { MovieId: movieId }),
          attributes: ['Id', 'FilmTerritoryId', 'FromDate'],
        });
        const idOf = new Map(created.map((r) => [`${r.FilmTerritoryId}|${dateOf(r.FromDate)}`, r.Id]));
        await m().MovieShareTerm.bulkCreate(
          items.flatMap((d) =>
            d.shares.map((s) => ({
              TenantId: ctx.tenantId,
              CreatedBy: ctx.userId,
              MovieDistributorId: idOf.get(`${d.filmTerritoryId}|${d.fromDate}`),
              WeekNo: s.weekNo,
              ShareBp: s.shareBp,
            })),
          ),
        );
      }
      const after = await loadDistributors(ctx, movieId);
      await audit(ctx, {
        action: 'MOVIE_DISTRIBUTORS_REPLACED',
        entity: 'Movie',
        entityId: movieId,
        before,
        after,
      });
      return { items: after, rowVersion };
    });
  }

  // ---- media ------------------------------------------------------------------------------------

  const ENTITY_OF = {
    [MOVIE_MEDIA_TYPES.POSTER]: 'movie-poster',
    [MOVIE_MEDIA_TYPES.BANNER]: 'movie-poster',
    [MOVIE_MEDIA_TYPES.STILL]: 'movie-still',
  };

  async function loadMedia(ctx, movieId) {
    const rows = await m().MovieMedia.findAll({
      where: withTenant(ctx, { MovieId: movieId }),
      attributes: ['MediaType', 'FilePath', 'SortOrder'],
      order: [
        ['MediaType', 'ASC'],
        ['SortOrder', 'ASC'],
        ['Id', 'ASC'],
      ],
    });
    return rows.map((r) => ({ mediaType: r.MediaType, filePath: r.FilePath, sortOrder: r.SortOrder }));
  }

  function getMedia(ctx, movieId) {
    return movies.read(ctx, async () => {
      const movie = await movies.findById(ctx, movieId, ['Id', 'RowVersion', 'TrailerUrl']);
      return {
        trailerUrl: movie.TrailerUrl ?? null,
        items: await loadMedia(ctx, movieId),
        rowVersion: rvOf(movie),
      };
    });
  }

  function mediaDetails(items) {
    const details = [];
    const count = { POSTER: 0, BANNER: 0, STILL: 0 };
    items.forEach((it, i) => {
      count[it.mediaType] += 1;
      if (it.mediaType !== MOVIE_MEDIA_TYPES.STILL && count[it.mediaType] > 1)
        details.push(detail(`body.items.${i}.mediaType`, `only one ${it.mediaType} per movie`, 'array.max'));
      if (it.mediaType === MOVIE_MEDIA_TYPES.STILL && count.STILL > MAX_STILLS)
        details.push(detail(`body.items.${i}.mediaType`, `at most ${MAX_STILLS} stills`, 'array.max'));
    });
    return details;
  }

  async function replaceMedia(ctx, movieId, { rowVersion: rv, trailerUrl, items }) {
    // Own tenant's image of the right entity, else 404 (D29), before anything is written.
    for (const it of items) assertOwnImage(ctx, it.filePath, ENTITY_OF[it.mediaType]);
    const details = mediaDetails(items);
    if (details.length) throw invalid(details);
    // new images must be uploaded md files; checked before the transaction (A3.6)
    const current = new Set((await movies.read(ctx, () => loadMedia(ctx, movieId))).map((x) => x.filePath));
    await assertFilesExist(
      ctx,
      items
        .map((it, i) => ({
          path: `body.items.${i}.filePath`,
          rel: it.filePath,
          entity: ENTITY_OF[it.mediaType],
        }))
        .filter((r) => !current.has(r.rel)),
    );
    return movies.write(ctx, 'media', async () => {
      const movie = await movies.findById(ctx, movieId, ['Id', 'TrailerUrl']);
      const before = { trailerUrl: movie.TrailerUrl ?? null, items: await loadMedia(ctx, movieId) };
      const rowVersion = await movies.touch(ctx, movieId, rv, { TrailerUrl: trailerUrl });
      await replaceRows(
        ctx,
        'MovieMedia',
        { MovieId: movieId },
        items.map((it) => ({
          MovieId: movieId,
          MediaType: it.mediaType,
          FilePath: it.filePath,
          SortOrder: it.sortOrder,
        })),
      );
      // A57: the media as written, in loadMedia()'s order (type, sort order, then insertion
      // order, which the stable sort keeps): no re-read of the rows just inserted.
      const written = items
        .map((it) => ({ mediaType: it.mediaType, filePath: it.filePath, sortOrder: it.sortOrder }))
        .sort((a, b) =>
          a.mediaType === b.mediaType ? a.sortOrder - b.sortOrder : a.mediaType < b.mediaType ? -1 : 1,
        );
      const after = { trailerUrl, items: written };
      const kept = new Set(items.map((it) => it.filePath));
      await dropUnreferencedAfterCommit(
        ctx,
        before.items.map((x) => x.filePath).filter((p) => !kept.has(p)),
      ); // A22
      await audit(ctx, { action: 'MOVIE_MEDIA_REPLACED', entity: 'Movie', entityId: movieId, before, after });
      return { ...after, rowVersion };
    });
  }

  // ---- sales channels ---------------------------------------------------------------------------

  /** Every active channel (no row = allowed), plus inactive ones the movie still has a row for. */
  async function loadSalesChannels(ctx, movieId) {
    // Sequential: a transaction owns one connection, which runs one query at a time (A32).
    const rows = await m().MovieSalesChannel.findAll({
      where: withTenant(ctx, { MovieId: movieId }),
      attributes: ['SalesChannelId', 'IsAllowed'],
    });
    const channels = await m().SalesChannel.findAll({
      where: withTenant(ctx, {}),
      attributes: ['Id', 'Name', 'Code', 'ChannelType', 'IsActive'],
      order: [['Name', 'ASC']],
    });
    const stored = new Map(rows.map((r) => [r.SalesChannelId, Boolean(r.IsAllowed)]));
    return channels
      .filter((c) => c.IsActive || stored.has(c.Id))
      .map((c) => ({
        salesChannelId: c.Id,
        name: c.Name,
        code: c.Code,
        channelType: c.ChannelType,
        isAllowed: stored.has(c.Id) ? stored.get(c.Id) : true,
      }));
  }

  function getSalesChannels(ctx, movieId) {
    return movies.read(ctx, async () => ({
      items: await loadSalesChannels(ctx, movieId),
      rowVersion: await movieRv(ctx, movieId),
    }));
  }

  function replaceSalesChannels(ctx, movieId, { rowVersion: rv, items }) {
    return movies.write(ctx, 'sales-channels', async () => {
      const rowVersion = await movies.touch(ctx, movieId, rv);
      const stored = await m().MovieSalesChannel.findAll({
        where: withTenant(ctx, { MovieId: movieId }),
        attributes: ['SalesChannelId', 'IsAllowed'],
      });
      const details = await assertAddedActive(
        ctx,
        'SalesChannel',
        items,
        'salesChannelId',
        stored.map((r) => r.SalesChannelId),
        (i) => `body.items.${i}.salesChannelId`,
        { tenant: true },
      );
      if (details.length) throw invalid(details);
      await replaceRows(
        ctx,
        'MovieSalesChannel',
        { MovieId: movieId },
        items.map((it) => ({ MovieId: movieId, SalesChannelId: it.salesChannelId, IsAllowed: it.isAllowed })),
      );
      await audit(ctx, {
        action: 'MOVIE_SALES_CHANNELS_REPLACED',
        entity: 'Movie',
        entityId: movieId,
        before: stored.map((r) => ({ salesChannelId: r.SalesChannelId, isAllowed: Boolean(r.IsAllowed) })),
        after: items,
      });
      return { items: await loadSalesChannels(ctx, movieId), rowVersion };
    });
  }

  // ---- cinema intervals -------------------------------------------------------------------------
  // Cinema-restricted staff see and replace only their cinemas' overrides; other cinemas' rows
  // are left as they are (D38).

  async function loadIntervals(ctx, movieId) {
    const rows = await m().MovieCinemaSetting.findAll({
      where: withTenant(ctx, { MovieId: movieId, ...cinemaScope(ctx, 'CinemaId') }),
      attributes: ['CinemaId', 'IntervalMinutes'],
      order: [['CinemaId', 'ASC']],
    });
    if (!rows.length) return [];
    const cinemas = await m().Cinema.findAll({
      where: withTenant(ctx, { Id: { [Op.in]: rows.map((r) => r.CinemaId) } }),
      attributes: ['Id', 'Name'],
    });
    const name = new Map(cinemas.map((c) => [c.Id, c.Name]));
    return rows.map((r) => ({
      cinemaId: r.CinemaId,
      cinemaName: name.get(r.CinemaId) ?? null,
      intervalMinutes: r.IntervalMinutes,
    }));
  }

  function getCinemaIntervals(ctx, movieId) {
    return movies.read(ctx, async () => ({
      items: await loadIntervals(ctx, movieId),
      rowVersion: await movieRv(ctx, movieId),
    }));
  }

  function replaceCinemaIntervals(ctx, movieId, { rowVersion: rv, items }) {
    return movies.write(ctx, 'cinema-intervals', async () => {
      const rowVersion = await movies.touch(ctx, movieId, rv);
      const before = await loadIntervals(ctx, movieId);
      const outOfScope = items
        .map((it, i) => [it, i])
        .filter(([it]) => !inCinemaScope(ctx, it.cinemaId))
        .map(([, i]) => detail(`body.items.${i}.cinemaId`, 'does not exist or is inactive'));
      const details = outOfScope.length
        ? outOfScope
        : await assertAddedActive(
            ctx,
            'Cinema',
            items,
            'cinemaId',
            before.map((b) => b.cinemaId),
            (i) => `body.items.${i}.cinemaId`,
            { tenant: true },
          );
      if (details.length) throw invalid(details);
      // an interval inside the film (A26); the row is X-locked by touch(), so this is current
      const film = await m().Movie.findOne({
        where: withTenant(ctx, { Id: movieId }),
        attributes: ['DurationMinutes'],
      });
      const tooLong = items
        .map((it, i) => [it, i])
        .filter(([it]) => it.intervalMinutes >= film.DurationMinutes)
        .map(([, i]) =>
          detail(`body.items.${i}.intervalMinutes`, 'must be less than the movie duration', 'number.less'),
        );
      if (tooLong.length) throw invalid(tooLong);
      await replaceRows(
        ctx,
        'MovieCinemaSetting',
        { MovieId: movieId, ...cinemaScope(ctx, 'CinemaId') },
        items.map((it) => ({ MovieId: movieId, CinemaId: it.cinemaId, IntervalMinutes: it.intervalMinutes })),
      );
      const after = await loadIntervals(ctx, movieId);
      await audit(ctx, {
        action: 'MOVIE_CINEMA_INTERVALS_REPLACED',
        entity: 'Movie',
        entityId: movieId,
        before,
        after,
      });
      return { items: after, rowVersion };
    });
  }

  return {
    getClassification,
    replaceClassification,
    getCredits,
    replaceCredits,
    getDistributors,
    replaceDistributors,
    getMedia,
    replaceMedia,
    getSalesChannels,
    replaceSalesChannels,
    getCinemaIntervals,
    replaceCinemaIntervals,
    _test: { overlapDetails, mediaDetails },
  };
}

module.exports = { createMovieTabs };
