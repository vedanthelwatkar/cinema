'use strict';
// /api/admin/movies — Movie on the generic master router (module Movies), plus its tabs from one
// route table: classification, cast & crew, distributors + share terms, media, sales channels,
// cinema intervals (docs/backoffice.md → Movies). Each tab is a whole list saved against the
// movie's rowVersion.
const { authorize } = require('@cbp/common/auth/middleware');
const { MODULES, ACTIONS, CREDIT_TYPES, MOVIE_MEDIA_TYPES } = require('@cbp/common/constants');
const { createMasterService } = require('../masters/createMasterService');
const { createMasterRouter } = require('../masters/createMasterRouter');
const { MOVIE } = require('../masters/movieMasters');
const { routeTable } = require('../http/routeTable');
const { createMovieTabs } = require('../services/movieTabs.service');
const v = require('../validators/movies.validators');

const M = MODULES.Movies;
const { read, edit } = ACTIONS;
const BASE = '/api/admin/movies';

const TABS = [
  {
    path: 'classification',
    v: v.classification,
    name: 'MovieClassification',
    get: 'getClassification',
    put: 'replaceClassification',
    what: 'languages, genres, video formats and sound formats (first = primary)',
  },
  {
    path: 'credits',
    v: v.credits,
    name: 'MovieCredits',
    get: 'getCredits',
    put: 'replaceCredits',
    what: 'cast & crew; characterName only for ACTOR',
  },
  {
    path: 'distributors',
    v: v.distributors,
    name: 'MovieDistributors',
    get: 'getDistributors',
    put: 'replaceDistributors',
    what: 'distributor per film territory and period, with weekly share terms (basis points); periods of one territory may not overlap',
  },
  {
    path: 'media',
    v: v.media,
    name: 'MovieMedia',
    get: 'getMedia',
    put: 'replaceMedia',
    what: 'poster, banner and stills (uploaded images of this tenant) and the https trailer URL',
  },
  {
    path: 'sales-channels',
    v: v.salesChannels,
    name: 'MovieSalesChannels',
    get: 'getSalesChannels',
    put: 'replaceSalesChannels',
    what: 'sales channels the movie may be sold on (a channel without a row is allowed)',
  },
  {
    path: 'cinema-intervals',
    v: v.cinemaIntervals,
    name: 'MovieCinemaIntervals',
    get: 'getCinemaIntervals',
    put: 'replaceCinemaIntervals',
    what: 'per-cinema interval overrides; cinema-restricted staff see and replace only their cinemas',
  },
];

const op = (verb, name) => `${verb}${name}`;

function tabTable(tabs) {
  return routeTable({
    base: BASE,
    tag: 'Movies',
    routes: TABS.flatMap((t) => [
      {
        method: 'get',
        path: `/:id/${t.path}`,
        perm: [M, read],
        schema: t.v.get,
        operationId: op('get', t.name),
        summary: `Movie ${t.what}, with the movie rowVersion`,
        response: t.name,
        handler: (req) => tabs[t.get](req.ctx, req.params.id),
      },
      {
        method: 'put',
        path: `/:id/${t.path}`,
        perm: [M, edit],
        schema: t.v.put,
        operationId: op('replace', t.name),
        summary: `Replace the movie ${t.what}; send the movie rowVersion. Refs added by this save must be active`,
        response: t.name,
        conflict: 'STALE_WRITE',
        handler: (req) => tabs[t.put](req.ctx, req.params.id, req.body),
      },
    ]),
  });
}

const int = { type: 'integer' };
const str = { type: 'string' };
const nstr = { type: 'string', nullable: true };
const date = { type: 'string', format: 'date' };
const ints = { type: 'array', items: int };
const obj = (properties) => ({ type: 'object', required: Object.keys(properties), properties });
const listOf = (props) => obj({ items: { type: 'array', items: obj(props) }, rowVersion: str });

const SCHEMAS = {
  MovieClassification: obj({
    languageIds: ints,
    genreIds: ints,
    movieFormatIds: ints,
    soundFormatIds: ints,
    rowVersion: str,
  }),
  MovieCredits: listOf({
    personId: int,
    personName: nstr,
    photoPath: nstr,
    creditType: { type: 'string', enum: Object.values(CREDIT_TYPES) },
    characterName: nstr,
    sortOrder: int,
  }),
  MovieDistributors: listOf({
    distributorId: int,
    distributorName: nstr,
    filmTerritoryId: int,
    filmTerritoryName: nstr,
    fromDate: date,
    toDate: { ...date, nullable: true },
    shares: { type: 'array', items: obj({ weekNo: int, shareBp: int }) },
  }),
  MovieMedia: {
    ...listOf({
      mediaType: { type: 'string', enum: Object.values(MOVIE_MEDIA_TYPES) },
      filePath: str,
      sortOrder: int,
    }),
  },
  MovieSalesChannels: listOf({
    salesChannelId: int,
    name: str,
    code: str,
    channelType: str,
    isAllowed: { type: 'boolean' },
  }),
  MovieCinemaIntervals: listOf({ cinemaId: int, cinemaName: nstr, intervalMinutes: int }),
};
SCHEMAS.MovieMedia.required = ['trailerUrl', 'items', 'rowVersion'];
SCHEMAS.MovieMedia.properties = { trailerUrl: nstr, ...SCHEMAS.MovieMedia.properties };

function mountMovies(app, { authenticate, tenantContext }) {
  const service = createMasterService(MOVIE);
  const readGuard = [authenticate, tenantContext, authorize(MOVIE.module, read)];
  const editGuard = [authenticate, tenantContext, authorize(MOVIE.module, edit)];
  tabTable(createMovieTabs(service)).mount(app, { authenticate, tenantContext });
  app.use(BASE, createMasterRouter({ service, readGuard, editGuard }));
  return service;
}

/** OpenAPI for the tabs (src/openapi.js adds the master paths). */
function moviesOpenApi() {
  return { paths: tabTable({}).openapi(), schemas: SCHEMAS };
}

module.exports = { mountMovies, moviesOpenApi, BASE };
