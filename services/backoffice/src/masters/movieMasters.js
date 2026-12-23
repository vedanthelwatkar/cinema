'use strict';
// Movie masters on the generic pattern (docs/backoffice.md → Movies; mockups Film-Master,
// Detail-creations-required-for-Movie-Creation). Permission module Movies. The movie's tabs
// (classification, cast & crew, distributors, media, sales channels, cinema intervals) are
// whole-list sub-resources in services/movieTabs.service.js, saved against the movie's
// RowVersion. TrailerUrl is read-only here: the media tab owns it (a master PUT is whole-record,
// D39d, and would otherwise clear it).
const Joi = require('joi');
const { fieldError, ValidationError, ConflictError, CODES } = require('@cbp/common/errors');
const { MODULES, ACTIONS, FILM_TYPES } = require('@cbp/common/constants');
const india = require('@cbp/common/india');
const { defineMaster } = require('./defineMaster');
const { assertOwnImage } = require('./companyMasters');
const f = require('./fields');
const { assertTenantWide } = require('../services/tenantWide');
const { maskEmail, maskTail } = require('../services/mask');
const { holds } = require('@cbp/common/auth/middleware');

const codeField = () => ({ column: 'Code', schema: f.code(20), required: true, search: true, sort: true });

/**
 * "Used by an active movie" for a row referenced from a movie tab table (D39a, D40): after the
 * master's CAS, read the links with READCOMMITTEDLOCK so a movie tab saving concurrently (which
 * reads this row WITH HOLDLOCK) is either seen or blocked. Lazy @cbp/db: tests build their fake
 * DB from these configs.
 */
function usedByActiveMovie(table, column, label) {
  // Static SQL per caller: table and column come from this module, never from a request.
  const sql = {
    MovieDistributor: `SELECT TOP 1 m.Id FROM dbo.MovieDistributor x WITH (READCOMMITTEDLOCK)
        JOIN dbo.Movie m WITH (READCOMMITTEDLOCK) ON m.TenantId = x.TenantId AND m.Id = x.MovieId
       WHERE x.TenantId = :tenantId AND x.DistributorId = :id AND m.IsActive = 1`,
    MovieDistributorTerritory: `SELECT TOP 1 m.Id FROM dbo.MovieDistributor x WITH (READCOMMITTEDLOCK)
        JOIN dbo.Movie m WITH (READCOMMITTEDLOCK) ON m.TenantId = x.TenantId AND m.Id = x.MovieId
       WHERE x.TenantId = :tenantId AND x.FilmTerritoryId = :id AND m.IsActive = 1`,
    MovieCredit: `SELECT TOP 1 m.Id FROM dbo.MovieCredit x WITH (READCOMMITTEDLOCK)
        JOIN dbo.Movie m WITH (READCOMMITTEDLOCK) ON m.TenantId = x.TenantId AND m.Id = x.MovieId
       WHERE x.TenantId = :tenantId AND x.PersonId = :id AND m.IsActive = 1`,
  }[`${table}${column === 'FilmTerritoryId' ? 'Territory' : ''}`];
  if (!sql) throw new Error(`usedByActiveMovie: ${table}.${column}`);
  return async function movieInUse(ctx, input, { op, existing }) {
    if (op !== 'deactivate') return;
    const { getSequelize, QueryTypes } = require('@cbp/db');
    const hit = await getSequelize().query(sql, {
      replacements: { tenantId: ctx.tenantId, id: existing.Id },
      type: QueryTypes.SELECT,
    });
    if (hit.length)
      throw new ConflictError(
        CODES.CONFLICT,
        `This ${label} is used by an active movie. Deactivate the movie or remove it from the movie first.`,
        { reason: 'IN_USE', usedBy: 'movie' },
      );
  };
}

async function distributorRules(ctx, input, { op }) {
  if (op !== 'create' && op !== 'update') return;
  if (!input.gstin) return;
  const { getModels } = require('@cbp/db');
  const state = input.stateId
    ? await getModels().State.findOne({ where: { Id: input.stateId }, attributes: ['Id', 'GstStateCode'] })
    : null;
  const problem = india.gstinProblem(input.gstin, { state });
  if (problem) throw fieldError('body.gstin', problem.message, problem.type);
}

const DISTRIBUTOR = defineMaster({
  key: 'distributors',
  model: 'Distributor',
  entity: 'Distributor',
  plural: 'Distributors',
  module: MODULES.Movies,
  defaultSort: 'name',
  fields: {
    code: codeField(),
    name: { column: 'Name', schema: f.name(150), required: true, search: true, sort: true },
    gstin: { column: 'Gstin', schema: Joi.string().trim().uppercase().length(15), search: true },
    contactName: { column: 'ContactName', schema: f.name(100) },
    contactEmail: { column: 'ContactEmail', schema: f.email() },
    contactPhone: { column: 'ContactPhone', schema: f.phone().max(15) },
    addressLine: { column: 'AddressLine', schema: f.text(300) },
    stateId: { column: 'StateId', schema: f.id(), filter: true, ref: { model: 'State', scope: 'global' } },
    remarks: { column: 'Remarks', schema: f.text(500) },
  },
  // N9: like a company's contacts, shortened for staff who only read
  present: (ctx, dto) =>
    holds(ctx, MODULES.Movies, ACTIONS.edit)
      ? dto
      : { ...dto, contactEmail: maskEmail(dto.contactEmail), contactPhone: maskTail(dto.contactPhone) },
  unique: { UQ_Distributor_TenantId_Code: 'code', UQ_Distributor_TenantId_Name: 'name' },
  beforeWrite: distributorRules,
  lockedChecks: usedByActiveMovie('MovieDistributor', 'DistributorId', 'distributor'),
});

async function personRules(ctx, input, { op, existing }) {
  if (op !== 'create' && op !== 'update') return;
  if (input.photoPath && (!existing || existing.PhotoPath !== input.photoPath))
    assertOwnImage(ctx, input.photoPath, 'person');
}

const PERSON = defineMaster({
  key: 'people',
  model: 'Person',
  entity: 'Person',
  plural: 'People',
  module: MODULES.Movies,
  defaultSort: 'name',
  fields: {
    code: codeField(),
    name: { column: 'Name', schema: f.name(150), required: true, search: true, sort: true },
    photoPath: { column: 'PhotoPath', schema: Joi.string().max(200) },
    bio: { column: 'Bio', schema: f.text(1000) },
  },
  unique: { UQ_Person_TenantId_Code: 'code' },
  files: { photoPath: 'person' },
  beforeWrite: personRules,
  lockedChecks: usedByActiveMovie('MovieCredit', 'PersonId', 'person'),
});

/**
 * Reactivating a movie (L5): its distributors, film territories and credited people must still
 * be active, the same "an active movie uses only active masters" rule that blocks deactivating
 * them. Runs BEFORE the movie's CAS (beforeActivate) and reads them with HOLDLOCK, the order a
 * master's own deactivation uses (CAS on the master, then read movies), so the two never wait on
 * each other in a cycle (A4.19, no 1205): a deactivation that committed first is seen here; one
 * that comes later waits for our shared lock, then sees this movie active. Batched reads, no loop.
 */
async function movieRefsActive(ctx, input, { op, existing }) {
  if (op !== 'activate') return;
  const { getModels, withTenant, LOCK, Op } = require('@cbp/db');
  const m = getModels();
  const where = withTenant(ctx, { MovieId: existing.Id });
  // Sequential: a transaction owns one connection, which runs one query at a time (A32).
  const links = await m.MovieDistributor.findAll({ where, attributes: ['DistributorId', 'FilmTerritoryId'] });
  const credits = await m.MovieCredit.findAll({ where, attributes: ['PersonId'] });
  // Every referenced row is read (and share-locked to commit), active or not.
  const inactive = async (model, ids) => {
    if (!ids.length) return false;
    const rows = await m[model].findAll({
      where: withTenant(ctx, { Id: { [Op.in]: [...new Set(ids)] } }),
      attributes: ['Id', 'IsActive'],
      ...LOCK.HOLD,
    });
    return rows.some((r) => !r.IsActive);
  };
  const refuse = (field, label) =>
    new ConflictError(
      CODES.CONFLICT,
      `This movie uses an inactive ${label}. Reactivate it or remove it from the movie first.`,
      { reason: 'REF_INACTIVE', field },
    );
  if (
    await inactive(
      'Distributor',
      links.map((l) => l.DistributorId),
    )
  )
    throw refuse('distributors', 'distributor');
  if (
    await inactive(
      'FilmTerritory',
      links.map((l) => l.FilmTerritoryId),
    )
  )
    throw refuse('distributors', 'film territory');
  if (
    await inactive(
      'Person',
      credits.map((c) => c.PersonId),
    )
  )
    throw refuse('credits', 'person');
}

const MOVIE = defineMaster({
  key: 'movies',
  model: 'Movie',
  entity: 'Movie',
  plural: 'Movies',
  module: MODULES.Movies,
  defaultSort: '-releaseDate',
  fields: {
    code: codeField(),
    title: { column: 'Title', schema: f.name(200), required: true, search: true, sort: true },
    originalTitle: { column: 'OriginalTitle', schema: f.name(200), search: true },
    tagLine: { column: 'TagLine', schema: f.text(200) },
    synopsis: { column: 'Synopsis', schema: f.text(1000) },
    durationMinutes: {
      column: 'DurationMinutes',
      schema: Joi.number().integer().min(1).max(600),
      required: true,
      sort: true,
    },
    intervalMinutes: {
      column: 'IntervalMinutes',
      schema: Joi.number().integer().min(0).max(60),
      default: 15,
    },
    endCreditMinutes: { column: 'EndCreditMinutes', schema: Joi.number().integer().min(0).max(60) },
    censorRatingId: {
      column: 'CensorRatingId',
      schema: f.id(),
      required: true,
      filter: true,
      ref: { model: 'CensorRating', scope: 'global' },
    },
    releaseDate: { column: 'ReleaseDate', schema: f.isoDate(), required: true, sort: true, type: 'date' },
    filmType: {
      column: 'FilmType',
      schema: Joi.string().valid(...Object.values(FILM_TYPES)),
      required: true,
      filter: true,
    },
    filmIndustryId: {
      column: 'FilmIndustryId',
      schema: f.id(),
      filter: true,
      ref: { model: 'FilmIndustry', scope: 'global' },
    },
    displayOrder: { column: 'DisplayOrder', schema: f.sortOrder(), default: 0, sort: true },
    trailerUrl: { column: 'TrailerUrl', readOnly: true, openapiType: 'string', nullable: true },
  },
  unique: { UQ_Movie_TenantId_Code: 'code' },
  beforeWrite: movieRules,
  beforeActivate: movieRefsActive,
  // TODO(Week 4, needs Show): refuse deactivation while future non-cancelled shows use the movie
  // (409 IN_USE), like the cinema rule; see test.todo in movies.routes.test.js.
});

/**
 * N5: one film row serves every cinema of the company (length, active state, channels, shares), so
 * only a tenant-wide user changes it. A cinema's own interval is the exception (movieTabs).
 */
const assertMovieTenantWide = (ctx) => assertTenantWide(ctx, 'A film belongs to every cinema');

/** The interval and the end credits fit inside the film (A26); the show's end time is start + trailers + length + interval (D97). */
async function movieRules(ctx, input, { op, existing }) {
  assertMovieTenantWide(ctx); // every write, activate and deactivate too; after the 404 lookup
  if (op !== 'create' && op !== 'update') return;
  const details = ['intervalMinutes', 'endCreditMinutes']
    .filter((k) => Number.isInteger(input[k]) && input[k] >= input.durationMinutes)
    .map((k) => ({ path: `body.${k}`, message: 'must be less than durationMinutes', type: 'number.less' }));
  if (op === 'update' && input.durationMinutes < existing.DurationMinutes) {
    // a shorter film must still be longer than every saved per-cinema interval
    const { getModels, withTenant, Op } = require('@cbp/db');
    const longer = await getModels().MovieCinemaSetting.findOne({
      where: withTenant(ctx, { MovieId: existing.Id, IntervalMinutes: { [Op.gte]: input.durationMinutes } }),
      attributes: ['CinemaId'],
    });
    if (longer)
      details.push({
        path: 'body.durationMinutes',
        message: 'must be longer than every cinema interval of this movie',
        type: 'number.min',
      });
  }
  if (details.length) throw new ValidationError('Request validation failed.', details);
}

const territoryInUse = usedByActiveMovie('MovieDistributor', 'FilmTerritoryId', 'film territory');

module.exports = { assertMovieTenantWide, DISTRIBUTOR, PERSON, MOVIE, usedByActiveMovie, territoryInUse };
