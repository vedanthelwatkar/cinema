'use strict';
// Reads of a route table that other modules' screens need too (e.g. the film's languages on the schedule). The
// table itself knows one module per route, so these are mounted in front of it, and named in its OpenAPI summary.
const { createRouter } = require('@cbp/common/http/createRouter');
const { toOpenApiPath } = require('@cbp/common/http/routeTable');
const { validate } = require('@cbp/common/validate');
const { authorize } = require('@cbp/common/auth/middleware');

/**
 * @param {string} base  the base of the table
 * @param {ReturnType<import('@cbp/common/http/routeTable').routeTable>} table
 * @param {Record<string, string[]>} readers  operationId of a GET → the other modules whose read opens it
 */
function sharedReads(base, table, readers) {
  const shared = table.routes.filter((r) => readers[r.operationId]);
  return {
    ...table,
    mount(app, guards) {
      const router = createRouter();
      for (const r of shared)
        router.get(
          r.path,
          guards.authenticate,
          guards.tenantContext,
          authorize.any([r.perm[0], ...readers[r.operationId]], r.perm[1]),
          validate(r.schema),
          async (req, res) => {
            res.status(200).json(await r.handler(req, res));
          },
        );
      app.use(base, router);
      return table.mount(app, guards);
    },
    openapi() {
      const paths = table.openapi();
      for (const r of shared) {
        const op = paths[`${base}${toOpenApiPath(r.path)}`].get;
        const [own, ...others] = [r.perm[0], ...readers[r.operationId]].map((m) => `${m}:${r.perm[1]}`);
        op.summary = op.summary.replace(`(${own})`, () => `(${[own, ...others].join(' or ')})`);
      }
      return paths;
    },
  };
}

module.exports = { sharedReads };
