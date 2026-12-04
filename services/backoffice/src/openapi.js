'use strict';
// OpenAPI for config-driven routes (generic masters), merged by scripts/gen-spec.js. Built from
// the same configs and Joi schemas the routers validate with.
const Joi = require('joi');
const { TENANT_MASTERS } = require('./masters/tenantMasters');
const { GLOBAL_MASTERS } = require('./masters/globalMasters');
const { masterPaths, masterSchemas, sharedSchemas, toOpenApi, ref, json, err } = require('./masters/openapi');
const { filmTerritoryStates } = require('./routes/masters.routes');

const MASTERS_BASE = '/api/admin/masters';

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
        summary: 'States mapped to a film territory, with the territory’s rowVersion (Masters:read).',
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
          'Replace the mapped states in one transaction; send the territory’s rowVersion (Masters:edit).',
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

module.exports = function generatedOpenApi() {
  const paths = {};
  const schemas = { ...sharedSchemas };
  for (const config of TENANT_MASTERS) {
    Object.assign(
      paths,
      masterPaths({
        config,
        basePath: `${MASTERS_BASE}/${config.key}`,
        tag: 'Masters',
        readNote: `${config.module}:read`,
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
        editNote: 'platform admin only, audited',
      }),
    );
    Object.assign(schemas, masterSchemas(config));
  }
  Object.assign(paths, filmTerritoryStatePaths());
  schemas.FilmTerritoryStatesInput = toOpenApi(Joi.object(filmTerritoryStates.body));
  schemas.FilmTerritoryStates = {
    type: 'object',
    required: ['stateIds', 'rowVersion'],
    properties: { stateIds: { type: 'array', items: { type: 'integer' } }, rowVersion: { type: 'string' } },
  };
  return { paths, schemas };
};
