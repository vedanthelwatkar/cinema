'use strict';
// OpenAPI for config-driven routes (generic masters), merged by scripts/gen-spec.js. Built from
// the same configs and Joi schemas the routers validate with.
const Joi = require('joi');
const { TENANT_MASTERS } = require('./masters/tenantMasters');
const { GLOBAL_MASTERS } = require('./masters/globalMasters');
const { toOpenApi, ref, json, err } = require('@cbp/common/http/joiOpenApi');
const { masterPaths, masterSchemas, sharedSchemas } = require('./masters/openapi');
const { COMPANY, BRAND } = require('./masters/companyMasters');
const { DISTRIBUTOR, PERSON, MOVIE } = require('./masters/movieMasters');
const { moviesOpenApi } = require('./routes/movies.routes');
const { taxOpenApi } = require('./routes/tax.routes');
const { CINEMA } = require('./masters/cinemaMasters');
const { operatingHours } = require('./validators/cinemas.validators');
const { filmTerritoryStates, companyTabs } = require('./validators/masters.validators');
const { usersOpenApi } = require('./routes/users.routes');
const { showsOpenApi } = require('./routes/shows.routes');
const { screensOpenApi } = require('./routes/screens.routes');
const { cinemasOpenApi } = require('./routes/cinemas.routes');
const { addressOpenApi } = require('./routes/address.routes');
const { paymentAccountsOpenApi } = require('./routes/paymentAccounts.routes');
const { settingsOpenApi } = require('./routes/settings.routes');
const { messagesOpenApi } = require('./routes/messages.routes');
const { bookingsOpenApi } = require('./routes/bookings.routes');
const { vouchersOpenApi } = require('./routes/vouchers.routes');
const { SCREEN } = require('./masters/screenMasters');

const MASTERS_BASE = '/api/admin/masters';

const SEAT_CATEGORY = TENANT_MASTERS.find((c) => c.key === 'seat-categories');

/** Every module whose read permission opens the list and one row. */
const readersOf = (config) =>
  [config.module, ...(config.readableWith || [])].map((m) => `${m}:read`).join(' or ');

function filmTerritoryStatePaths() {
  const idParam = [
    { in: 'path', name: 'id', required: true, schema: { type: 'integer', minimum: 1, maximum: 2147483647 } },
  ];
  const out = ref('FilmTerritoryStates');
  return {
    [`${MASTERS_BASE}/film-territories/{id}/states`]: {
      get: {
        tags: ['Masters'],
        operationId: 'getFilmTerritoryStates',
        summary:
          'The states your company maps to a film territory, with the mapping’s rowVersion (Masters:read).',
        parameters: idParam,
        responses: {
          200: { description: 'Mapping', ...json(out) },
          400: err('BadRequest'),
          401: err('Unauthenticated'),
          403: err('Forbidden'),
          404: err('NotFound'),
        },
      },
      put: {
        tags: ['Masters'],
        operationId: 'replaceFilmTerritoryStates',
        summary:
          'Replace your company’s mapped states in one transaction; send the mapping’s rowVersion (Masters:edit).',
        parameters: idParam,
        requestBody: { required: true, ...json(ref('FilmTerritoryStatesInput')) },
        responses: {
          200: { description: 'Mapping', ...json(out) },
          400: err('BadRequest'),
          401: err('Unauthenticated'),
          403: err('Forbidden'),
          404: err('NotFound'),
          409: { description: 'STALE_WRITE', ...json(ref('ErrorBody')) },
        },
      },
    },
  };
}

function operatingHoursPaths() {
  const id = {
    in: 'path',
    name: 'id',
    required: true,
    schema: { type: 'integer', minimum: 1, maximum: 2147483647 },
  };
  const out = ref('CinemaOperatingHours');
  const errors = {
    400: err('BadRequest'),
    401: err('Unauthenticated'),
    403: err('Forbidden'),
    404: err('NotFound'),
  };
  return {
    '/api/admin/cinemas/{id}/operating-hours': {
      get: {
        tags: ['Cinemas'],
        operationId: 'getCinemaOperatingHours',
        summary: 'Weekly operating hours (cinema-local HH:MM), with the cinema rowVersion (Cinemas:read).',
        parameters: [id],
        responses: { 200: { description: 'Hours', ...json(out) }, ...errors },
      },
      put: {
        tags: ['Cinemas'],
        operationId: 'replaceCinemaOperatingHours',
        summary:
          'Replace the week in one transaction; send the cinema rowVersion. closesAt <= opensAt means after midnight (Cinemas:edit).',
        parameters: [id],
        requestBody: { required: true, ...json(ref('CinemaOperatingHoursInput')) },
        responses: {
          200: { description: 'Hours', ...json(out) },
          ...errors,
          409: { description: 'STALE_WRITE', ...json(ref('ErrorBody')) },
        },
      },
    },
  };
}

const TAB_NAMES = { gst: 'CompanyGst', contacts: 'CompanyContacts', documents: 'CompanyDocuments' };

function companyTabPaths() {
  const id = {
    in: 'path',
    name: 'id',
    required: true,
    schema: { type: 'integer', minimum: 1, maximum: 2147483647 },
  };
  const paths = {};
  for (const [tab, name] of Object.entries(TAB_NAMES)) {
    const out = ref(name);
    paths[`${MASTERS_BASE}/companies/{id}/${tab}`] = {
      get: {
        tags: ['Masters'],
        operationId: `get${name}`,
        summary: `Company ${tab} tab, with the company's rowVersion (Masters:read).`,
        parameters: [id],
        responses: {
          200: { description: 'Tab', ...json(out) },
          400: err('BadRequest'),
          401: err('Unauthenticated'),
          403: err('Forbidden'),
          404: err('NotFound'),
        },
      },
      put: {
        tags: ['Masters'],
        operationId: `replace${name}`,
        summary: `Replace the company's ${tab} rows in one transaction; send the company's rowVersion (Masters:edit).`,
        parameters: [id],
        requestBody: { required: true, ...json(ref(`${name}Input`)) },
        responses: {
          200: { description: 'Tab', ...json(out) },
          400: err('BadRequest'),
          401: err('Unauthenticated'),
          403: err('Forbidden'),
          404: err('NotFound'),
          409: { description: 'STALE_WRITE or DUPLICATE', ...json(ref('ErrorBody')) },
        },
      },
    };
  }
  const ifMatch = {
    in: 'header',
    name: 'If-Match',
    required: true,
    description: "The category's rowVersion (quotes optional)",
    schema: { type: 'string' },
  };
  const iconResult = {
    description: 'Stored',
    content: {
      'application/json': {
        schema: {
          type: 'object',
          required: ['iconSha256', 'rowVersion'],
          properties: { iconSha256: { type: 'string', nullable: true }, rowVersion: { type: 'string' } },
        },
      },
    },
  };
  paths[`${MASTERS_BASE}/seat-categories/{id}/icon`] = {
    get: {
      tags: ['Masters'],
      operationId: 'getSeatCategoryIcon',
      summary: `The seat icon (WebP, 128×128, D80). ETag = iconSha256; If-None-Match → 304. ${readersOf(SEAT_CATEGORY)}; no icon or another tenant → 404.`,
      parameters: [id, { in: 'header', name: 'If-None-Match', schema: { type: 'string' } }],
      responses: {
        200: {
          description: 'The icon',
          content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } },
        },
        304: { description: 'Not modified' },
        400: err('BadRequest'),
        401: err('Unauthenticated'),
        403: err('Forbidden'),
        404: err('NotFound'),
      },
    },
    put: {
      tags: ['Masters'],
      operationId: 'setSeatCategoryIcon',
      summary:
        'Set the seat icon: JPEG/PNG/WebP up to 1 MB, re-encoded to a 128×128 WebP of at most 64 KB. Masters:edit; stale If-Match → 409.',
      parameters: [id, ifMatch],
      requestBody: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object',
              required: ['file'],
              properties: { file: { type: 'string', format: 'binary' } },
            },
          },
        },
      },
      responses: {
        200: iconResult,
        400: err('BadRequest'),
        401: err('Unauthenticated'),
        403: err('Forbidden'),
        404: err('NotFound'),
        409: err('Conflict'),
        413: { description: 'File or icon too large (PAYLOAD_TOO_LARGE)' },
        415: { description: 'Not a JPEG, PNG or WebP image (UNSUPPORTED_MEDIA_TYPE)' },
      },
    },
    delete: {
      tags: ['Masters'],
      operationId: 'removeSeatCategoryIcon',
      summary: 'Remove the seat icon. Masters:edit; stale If-Match → 409.',
      parameters: [id, ifMatch],
      responses: {
        200: iconResult,
        400: err('BadRequest'),
        401: err('Unauthenticated'),
        403: err('Forbidden'),
        404: err('NotFound'),
        409: err('Conflict'),
      },
    },
  };
  paths[`${MASTERS_BASE}/companies/{id}/documents/{documentId}/download`] = {
    get: {
      tags: ['Masters'],
      operationId: 'downloadCompanyDocument',
      summary:
        'Download a company document (PDF, attachment, never cached). Masters:edit (D37); another tenant → 404.',
      parameters: [id, { ...id, name: 'documentId' }],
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
  return paths;
}

/** Fields a reader without Masters:edit gets as null (N8). */
const READER_NULL = { documents: ['filePath'] };

function companyTabSchemas() {
  const out = {};
  for (const [tab, name] of Object.entries(TAB_NAMES)) {
    const input = toOpenApi(Joi.object(companyTabs[tab].body));
    out[`${name}Input`] = input;
    const item = input.properties.items.items;
    out[name] = {
      type: 'object',
      required: ['items', 'rowVersion'],
      properties: {
        items: {
          type: 'array',
          items: {
            ...item,
            required: ['id', ...(item.required || [])],
            properties: {
              id: { type: 'integer' },
              ...item.properties,
              ...(READER_NULL[tab] || []).reduce(
                (o, k) => ({ ...o, [k]: { ...item.properties[k], nullable: true } }),
                {},
              ),
            },
          },
        },
        rowVersion: { type: 'string' },
      },
    };
  }
  return out;
}

module.exports = function generatedOpenApi() {
  const paths = {};
  const schemas = { ...sharedSchemas };
  for (const config of [...TENANT_MASTERS, COMPANY, BRAND, DISTRIBUTOR, PERSON]) {
    Object.assign(
      paths,
      masterPaths({
        config,
        basePath: `${MASTERS_BASE}/${config.key}`,
        tag: config.module === 'Movies' ? 'Movies' : 'Masters',
        readNote: readersOf(config),
        createNote: `${config.module}:create`,
        editNote: `${config.module}:edit`,
      }),
    );
    Object.assign(schemas, masterSchemas(config));
  }
  for (const config of GLOBAL_MASTERS) {
    Object.assign(
      paths,
      masterPaths({
        config,
        basePath: `/api/admin/global-masters/${config.key}`,
        tag: 'Global masters',
        editable: false,
        readNote: 'any signed-in staff user',
      }),
      masterPaths({
        config,
        basePath: `/api/admin/platform/masters/${config.key}`,
        tag: 'Platform',
        opPrefix: 'platform',
        readNote: 'platform admin only',
        createNote: 'platform admin only, audited',
        editNote: 'platform admin only, audited',
      }),
    );
    Object.assign(schemas, masterSchemas(config));
  }
  Object.assign(
    paths,
    masterPaths({
      config: CINEMA,
      basePath: '/api/admin/cinemas',
      tag: 'Cinemas',
      readNote: `${readersOf(CINEMA)}; without Cinemas:read the GSTIN, FSSAI, contact details and remarks are null; cinema-restricted staff see only their cinemas`,
      createNote: 'Cinemas:create; tenant-wide users only',
      editNote: 'Cinemas:edit',
    }),
  );
  Object.assign(schemas, masterSchemas(CINEMA));
  Object.assign(paths, operatingHoursPaths());
  schemas.CinemaOperatingHoursInput = toOpenApi(Joi.object(operatingHours.body));
  // Joi .when() isn't expressible here: times are required unless isClosed, then null.
  for (const k of ['opensAt', 'closesAt'])
    Object.assign(schemas.CinemaOperatingHoursInput.properties.items.items.properties[k], {
      nullable: true,
      description: 'HH:MM cinema-local; required unless isClosed (then null)',
    });
  schemas.CinemaOperatingHours = {
    type: 'object',
    required: ['items', 'rowVersion'],
    properties: {
      items: { type: 'array', items: schemas.CinemaOperatingHoursInput.properties.items.items },
      rowVersion: { type: 'string' },
    },
  };
  Object.assign(paths, filmTerritoryStatePaths(), companyTabPaths());
  Object.assign(schemas, companyTabSchemas());
  Object.assign(
    paths,
    masterPaths({
      config: SCREEN,
      basePath: '/api/admin/screens',
      tag: 'Screens',
      readNote: `${readersOf(SCREEN)}; cinema-restricted staff see only screens of their cinemas`,
      createNote: 'Screens:create; capacity is set by publishing a layout',
      editNote: 'Screens:edit; capacity is set by publishing a layout',
    }),
  );
  Object.assign(schemas, masterSchemas(SCREEN));
  const screensSpec = screensOpenApi();
  Object.assign(paths, screensSpec.paths);
  Object.assign(schemas, screensSpec.schemas);
  const cinemasSpec = cinemasOpenApi();
  Object.assign(paths, cinemasSpec.paths);
  Object.assign(schemas, cinemasSpec.schemas);
  Object.assign(
    paths,
    masterPaths({
      config: MOVIE,
      basePath: '/api/admin/movies',
      tag: 'Movies',
      readNote: readersOf(MOVIE),
      createNote: 'Movies:create; the trailer URL is set on the media tab',
      editNote: 'Movies:edit; the trailer URL is set on the media tab',
    }),
  );
  Object.assign(schemas, masterSchemas(MOVIE));
  const moviesSpec = moviesOpenApi();
  Object.assign(paths, moviesSpec.paths);
  Object.assign(schemas, moviesSpec.schemas);
  const showsSpec = showsOpenApi();
  Object.assign(paths, showsSpec.paths);
  Object.assign(schemas, showsSpec.schemas);
  const addressSpec = addressOpenApi();
  Object.assign(paths, addressSpec.paths);
  Object.assign(schemas, addressSpec.schemas);
  const paymentAccountsSpec = paymentAccountsOpenApi();
  Object.assign(paths, paymentAccountsSpec.paths);
  Object.assign(schemas, paymentAccountsSpec.schemas);
  const settingsSpec = settingsOpenApi();
  Object.assign(paths, settingsSpec.paths);
  Object.assign(schemas, settingsSpec.schemas);
  const messagesSpec = messagesOpenApi();
  Object.assign(paths, messagesSpec.paths);
  Object.assign(schemas, messagesSpec.schemas);
  const bookingsSpec = bookingsOpenApi();
  Object.assign(paths, bookingsSpec.paths);
  Object.assign(schemas, bookingsSpec.schemas);
  const vouchersSpec = vouchersOpenApi();
  Object.assign(paths, vouchersSpec.paths);
  Object.assign(schemas, vouchersSpec.schemas);
  const taxSpec = taxOpenApi();
  Object.assign(paths, taxSpec.paths);
  Object.assign(schemas, taxSpec.schemas);
  const usersSpec = usersOpenApi();
  Object.assign(paths, usersSpec.paths);
  Object.assign(schemas, usersSpec.schemas);
  schemas.FilmTerritoryStatesInput = toOpenApi(Joi.object(filmTerritoryStates.body));
  schemas.FilmTerritoryStates = {
    type: 'object',
    required: ['stateIds', 'rowVersion'],
    properties: { stateIds: { type: 'array', items: { type: 'integer' } }, rowVersion: { type: 'string' } },
  };
  return { paths, schemas };
};
