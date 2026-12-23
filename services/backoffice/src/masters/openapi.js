'use strict';
// OpenAPI paths + schemas for master routers, generated from the master config (the same Joi
// schemas the validator uses). Merged into openapi/backoffice.json by scripts/gen-spec.js.
const Joi = require('joi');
const { toOpenApi } = require('./fields');

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema) => ({ content: { 'application/json': { schema } } });
const err = (name) => ({ $ref: `#/components/responses/${name}` });

function paramsFrom(querySchema) {
  return Object.entries(querySchema).map(([name, schema]) => ({
    in: 'query',
    name,
    schema: toOpenApi(schema),
  }));
}

/** DTO, input and page schemas for one master. */
function masterSchemas(config) {
  const E = config.entity;
  const props = { id: { type: 'integer' } };
  for (const [k, fld] of Object.entries(config.fields)) {
    const base = fld.readOnly ? { type: fld.openapiType || 'boolean' } : toOpenApi(fld.schema);
    delete base.default;
    const nullable = fld.readOnly ? Boolean(fld.nullable) : !fld.required;
    props[k] = nullable ? { ...base, nullable: true } : base;
  }
  Object.assign(props, {
    isActive: { type: 'boolean' },
    rowVersion: { type: 'string', description: 'send back unchanged on update (optimistic concurrency)' },
    createdAtUtc: { type: 'string', format: 'date-time' },
    updatedAtUtc: { type: 'string', format: 'date-time' },
  });
  const input = toOpenApi(Joi.object(config.schemas.create.body));
  const update = toOpenApi(Joi.object(config.schemas.update.body));
  return {
    [E]: { type: 'object', required: Object.keys(props), properties: props },
    [`${E}Input`]: input,
    [`${E}Update`]: update,
    [`${E}Page`]: {
      type: 'object',
      required: ['items', 'page', 'pageSize', 'total'],
      properties: {
        items: { type: 'array', items: ref(E) },
        page: { type: 'integer' },
        pageSize: { type: 'integer' },
        total: { type: 'integer' },
      },
    },
  };
}

/**
 * @param {object} o
 * @param {object} o.config     defineMaster() result
 * @param {string} o.basePath   e.g. /api/admin/masters/areas
 * @param {string} o.tag
 * @param {string} [o.opPrefix] operationId prefix, e.g. 'platform'
 * @param {boolean} [o.editable] include write operations
 * @param {string} [o.readNote] / [o.createNote] / [o.editNote] permission notes in summaries
 */
function masterPaths({
  config,
  basePath,
  tag,
  opPrefix = '',
  editable = true,
  readNote,
  createNote,
  editNote,
}) {
  const E = config.entity;
  const op = (verb, noun) => {
    const id = `${verb}${noun}`;
    return opPrefix ? `${opPrefix}${id[0].toUpperCase()}${id.slice(1)}` : id;
  };
  const idParam = [
    { in: 'path', name: 'id', required: true, schema: { type: 'integer', minimum: 1, maximum: 2147483647 } },
  ];
  const rNote = readNote ? ` (${readNote})` : '';
  const cNote = createNote ? ` (${createNote})` : '';
  const eNote = editNote ? ` (${editNote})` : '';
  const paths = {
    [basePath]: {
      get: {
        tags: [tag],
        operationId: op('list', config.plural),
        summary: `List ${config.plural}${rNote}.`,
        parameters: paramsFrom(config.schemas.list.query),
        responses: {
          200: { description: 'Page', ...json(ref(`${E}Page`)) },
          400: err('BadRequest'),
          401: err('Unauthenticated'),
          403: err('Forbidden'),
        },
      },
    },
    [`${basePath}/{id}`]: {
      get: {
        tags: [tag],
        operationId: op('get', E),
        summary: `Get one ${E}${rNote}.`,
        parameters: idParam,
        responses: {
          200: { description: E, ...json(ref(E)) },
          400: err('BadRequest'),
          401: err('Unauthenticated'),
          403: err('Forbidden'),
          404: err('NotFound'),
        },
      },
    },
  };
  if (!editable) return paths;

  // The 409 reasons each write can return (createMasterService, beforeWrite rules; A66).
  const CONFLICTS = {
    create: 'DUPLICATE (details.field) or CONFLICT (REF_INACTIVE: a referenced row is inactive)',
    update: 'DUPLICATE (details.field), STALE_WRITE or CONFLICT (REF_INACTIVE: a referenced row is inactive)',
    activate:
      'DUPLICATE (details.field), STALE_WRITE or CONFLICT (REF_INACTIVE: it references an inactive row)',
    deactivate: 'STALE_WRITE or CONFLICT (IN_USE: an active row uses it; SYSTEM_ROW: a seeded system row)',
  };
  const writeResponses = (ok, verb) => ({
    [ok]: { description: E, ...json(ref(E)) },
    400: err('BadRequest'),
    401: err('Unauthenticated'),
    403: err('Forbidden'),
    ...(ok === 201 ? {} : { 404: err('NotFound') }),
    409: { description: CONFLICTS[verb], ...json(ref('ErrorBody')) },
  });
  paths[basePath].post = {
    tags: [tag],
    operationId: op('create', E),
    summary: `Create ${E}${cNote}.`,
    requestBody: { required: true, ...json(ref(`${E}Input`)) },
    responses: writeResponses(201, 'create'),
  };
  paths[`${basePath}/{id}`].put = {
    tags: [tag],
    operationId: op('update', E),
    summary: `Replace ${E} (send rowVersion; 409 STALE_WRITE if it changed)${eNote}.`,
    parameters: idParam,
    requestBody: { required: true, ...json(ref(`${E}Update`)) },
    responses: writeResponses(200, 'update'),
  };
  for (const verb of ['activate', 'deactivate']) {
    paths[`${basePath}/{id}/${verb}`] = {
      post: {
        tags: [tag],
        operationId: op(verb, E),
        summary: `${verb[0].toUpperCase()}${verb.slice(1)} ${E}${eNote}.`,
        parameters: idParam,
        requestBody: { required: true, ...json(ref('RowVersionInput')) },
        responses: writeResponses(200, verb),
      },
    };
  }
  return paths;
}

const sharedSchemas = {
  RowVersionInput: {
    type: 'object',
    required: ['rowVersion'],
    properties: { rowVersion: { type: 'string', pattern: '^[A-Za-z0-9+/]{11}=$' } },
  },
};

module.exports = { masterPaths, masterSchemas, sharedSchemas, toOpenApi, paramsFrom, ref, json, err };
