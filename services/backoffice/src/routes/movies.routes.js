'use strict';
// /api/admin/movies — Movie on the generic master router (module Movies), plus its tabs from one
// route table: classification, cast & crew, distributors + share terms, media, sales channels,
// cinema intervals, censor certificate, rebates (docs/backoffice.md → Movies). Each tab is saved whole
// against the movie's rowVersion. The certificate PDF downloads with Movies:edit only.
const { authorize } = require('@cbp/common/auth/middleware');
const { validate } = require('@cbp/common/validate');
const { createRouter } = require('@cbp/common/http/createRouter');
const {
  MODULES,
  ACTIONS,
  CREDIT_TYPES,
  MOVIE_MEDIA_TYPES,
  REBATE_BENEFITS,
} = require('@cbp/common/constants');
const { createMasterService } = require('../masters/createMasterService');
const { createMasterRouter } = require('../masters/createMasterRouter');
const { MOVIE } = require('../masters/movieMasters');
const { routeTable } = require('@cbp/common/http/routeTable');
const { createMovieTabs } = require('../services/movieTabs.service');
const { createMovieCertificate } = require('../services/movieCertificate.service');
const { createMovieRebates } = require('../services/movieRebates.service');
const { sendPdf } = require('../http/sendPdf');
const { sharedReads } = require('../http/sharedReads');
const { err } = require('@cbp/common/http/joiOpenApi');
const v = require('../validators/movies.validators');

const M = MODULES.Movies;
const { read, create, edit } = ACTIONS;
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
    // N5: the share percentages are a commercial term; box office and other readers don't see them
    readPerm: edit,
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
  {
    path: 'certificate',
    v: v.certificate,
    name: 'MovieCertificate',
    get: 'getCertificate',
    put: 'replaceCertificate',
    what: 'censor certificate (number, issue date and the uploaded movie-certificate PDF; null removes it)',
  },
  {
    path: 'rebates',
    v: v.rebates,
    name: 'MovieRebates',
    get: 'getRebates',
    put: 'replaceRebates',
    what: "tax-free or rebate periods per state; correctPastBookings runs the client's rebate procedure with the save (correctedBookings = its count)",
    unprocessable:
      'REBATE_NOT_CONFIGURED: correctPastBookings while the rebate procedure is not connected; nothing is saved',
  },
];

const op = (verb, name) => `${verb}${name}`;

// A show's language, format and channels are chosen from the film's.
const SHARED = {
  getMovieClassification: [MODULES.Schedules],
  getMovieSalesChannels: [MODULES.Schedules],
};

function tabTable(tabs) {
  const table = routeTable({
    base: BASE,
    tag: 'Movies',
    routes: TABS.flatMap((t) => [
      {
        method: 'get',
        path: `/:id/${t.path}`,
        perm: [M, t.readPerm || read],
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
        unprocessable: t.unprocessable,
        handler: (req) => tabs[t.put](req.ctx, req.params.id, req.body),
      },
    ]),
  });
  return sharedReads(BASE, table, SHARED);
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
  MovieCertificate: obj({
    certificate: {
      ...obj({
        certificateNumber: str,
        issuedOn: { ...date, nullable: true },
        filePath: nstr,
        fileName: str,
      }),
      nullable: true,
    },
    rowVersion: str,
  }),
};
SCHEMAS.MovieRebates = obj({
  items: {
    type: 'array',
    items: obj({
      stateId: int,
      stateName: nstr,
      benefitType: { type: 'string', enum: Object.values(REBATE_BENEFITS) },
      rebateBp: { type: 'integer', nullable: true },
      fromDate: date,
      toDate: { ...date, nullable: true },
      notificationRef: nstr,
      remarks: nstr,
    }),
  },
  correctionAvailable: { type: 'boolean' },
  correctedBookings: { type: 'integer', nullable: true },
  rowVersion: str,
});
SCHEMAS.MovieMedia.required = ['trailerUrl', 'items', 'rowVersion'];
SCHEMAS.MovieMedia.properties = { trailerUrl: nstr, ...SCHEMAS.MovieMedia.properties };

function mountMovies(app, { authenticate, tenantContext, roots, procedures }) {
  const service = createMasterService(MOVIE);
  const readers = [MOVIE.module, ...MOVIE.readableWith];
  const readGuard = [authenticate, tenantContext, authorize.any(readers, read)];
  const createGuard = [authenticate, tenantContext, authorize(MOVIE.module, create)];
  const editGuard = [authenticate, tenantContext, authorize(MOVIE.module, edit)];
  const certificate = createMovieCertificate(service, { roots });
  const rebates = createMovieRebates(service, { procedures });
  tabTable({ ...createMovieTabs(service), ...certificate, ...rebates }).mount(app, {
    authenticate,
    tenantContext,
  });
  // Movies:edit, not read: like company documents (D37, Q27).
  const files = createRouter();
  files.get('/:id/certificate/download', ...editGuard, validate(v.certificate.download), async (req, res) => {
    const { abs, fileName } = await certificate.certificateFile(req.ctx, req.params.id);
    await sendPdf(res, abs, fileName);
  });
  app.use(BASE, files);
  app.use(BASE, createMasterRouter({ service, readGuard, createGuard, editGuard }));
  return service;
}

/** OpenAPI for the tabs (src/openapi.js adds the master paths). */
function moviesOpenApi() {
  const paths = tabTable({}).openapi();
  paths[`${BASE}/{id}/certificate/download`] = {
    get: {
      tags: ['Movies'],
      operationId: 'downloadMovieCertificate',
      summary: 'Download the censor certificate PDF (attachment, no-store) (Movies:edit)',
      parameters: [
        {
          in: 'path',
          name: 'id',
          required: true,
          schema: { type: 'integer', minimum: 1, maximum: 2147483647 },
        },
      ],
      responses: {
        200: {
          description: 'The PDF',
          content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
        },
        400: err('BadRequest'),
        401: err('Unauthenticated'),
        403: err('Forbidden'),
        404: err('NotFound'),
      },
    },
  };
  return { paths, schemas: SCHEMAS };
}

module.exports = { mountMovies, moviesOpenApi, BASE };
