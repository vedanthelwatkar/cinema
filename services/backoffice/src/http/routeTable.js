'use strict';
// One table per resource → the Express router AND its OpenAPI paths, from the same Joi schemas,
// so the spec can't drift from the validator (like the master configs). Each route is:
//   authenticate → tenantContext → authorize(module, action) → [limit] → validate(schema) → handler.
// limit: true on a route puts the table's `limiter` (passed to mount) in front of it.
//
//   routeTable({ base: '/api/admin/users', tag: 'Users', routes: [
//     { method: 'get', path: '/:id', perm: [MODULES.Users, ACTIONS.read], schema: { params },
//       operationId: 'getUser', summary: '…', response: 'UserDetail', handler: (req) => … },
//   ]})
// perm's action may be a list: any one of them is enough. perm: 'self' = any signed-in staff user.
// response: a components/schemas name, an inline schema object, or null with status 204.
// conflict / unprocessable: the 409 / 422 description (codes and reasons the handler can return).
const Joi = require('joi');
const { createRouter } = require('@cbp/common/http/createRouter');
const { validate } = require('@cbp/common/validate');
const { authorize } = require('@cbp/common/auth/middleware');
const { toOpenApi } = require('../masters/fields');
const { ref, json, err } = require('../masters/openapi');

const toOpenApiPath = (p) => p.replace(/:([A-Za-z]+)/g, '{$1}');

function parameters(schema = {}) {
  const out = [];
  for (const [name, s] of Object.entries(schema.params || {}))
    out.push({ in: 'path', name, required: true, schema: toOpenApi(s) });
  for (const [name, s] of Object.entries(schema.query || {})) {
    const desc = s.describe();
    out.push({
      in: 'query',
      name,
      required: Boolean(desc.flags && desc.flags.presence === 'required'),
      schema: toOpenApi(s),
    });
  }
  return out;
}

function routeTable({ base, tag, routes }) {
  function mount(app, { authenticate, tenantContext, limiter }) {
    const router = createRouter();
    const pass = (req, res, next) => next();
    for (const r of routes) {
      router[r.method](
        r.path,
        authenticate,
        tenantContext,
        r.perm === 'self' ? authorize.self() : authorize(r.perm[0], r.perm[1]),
        r.limit && limiter ? limiter : pass,
        validate(r.schema || {}),
        async (req, res) => {
          const result = await r.handler(req);
          const status = r.status || (r.method === 'post' && r.created ? 201 : 200);
          if (status === 204) return res.status(204).end();
          return res.status(status).json(result);
        },
      );
    }
    app.use(base, router);
    return router;
  }

  function openapi() {
    const paths = {};
    for (const r of routes) {
      const p = `${base}${r.path === '/' ? '' : toOpenApiPath(r.path)}`;
      const status = r.status || (r.method === 'post' && r.created ? 201 : 200);
      const responses = {
        [status]:
          status === 204
            ? { description: 'Done' }
            : { description: 'OK', ...json(typeof r.response === 'string' ? ref(r.response) : r.response) },
        400: err('BadRequest'),
        401: err('Unauthenticated'),
        403: err('Forbidden'),
        404: err('NotFound'),
      };
      if (r.conflict) responses[409] = { description: r.conflict, ...json(ref('ErrorBody')) };
      if (r.limit) responses[429] = err('TooManyRequests');
      if (r.unprocessable) responses[422] = { description: r.unprocessable, ...json(ref('ErrorBody')) };
      const op = {
        tags: [tag],
        operationId: r.operationId,
        summary: `${r.summary} (${
          r.perm === 'self'
            ? 'any signed-in staff user'
            : []
                .concat(r.perm[1])
                .map((a) => `${r.perm[0]}:${a}`)
                .join(' or ')
        })`,
        parameters: parameters(r.schema),
        responses,
      };
      if (r.schema && r.schema.body) {
        const body = Joi.isSchema(r.schema.body) ? r.schema.body : Joi.object(r.schema.body);
        op.requestBody = { required: true, ...json(toOpenApi(body)) };
      }
      paths[p] = { ...(paths[p] || {}), [r.method]: op };
    }
    return paths;
  }

  return { mount, openapi, routes };
}

/** Page wrapper schema for a DTO schema name. */
const pageOf = (name) => ({
  type: 'object',
  required: ['items', 'page', 'pageSize', 'total'],
  properties: {
    items: { type: 'array', items: ref(name) },
    page: { type: 'integer' },
    pageSize: { type: 'integer' },
    total: { type: 'integer' },
  },
});

/** A49: a keyset page; pass nextCursor back as ?cursor= until it is null. */
const cursorPageOf = (name) => ({
  type: 'object',
  required: ['items', 'pageSize', 'nextCursor'],
  properties: {
    items: { type: 'array', items: ref(name) },
    pageSize: { type: 'integer' },
    nextCursor: { type: 'string', nullable: true },
  },
});

module.exports = { routeTable, pageOf, cursorPageOf, toOpenApiPath };
