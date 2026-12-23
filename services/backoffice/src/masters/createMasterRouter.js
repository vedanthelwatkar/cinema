'use strict';
// Generic master routes. Every route: authenticate → tenantContext → authorize → validate →
// handler → service. The inline handler IS the controller (D64): it only moves req.ctx /
// params / query / body into one service call and the result into the response; every rule is
// in the service. The OpenAPI for these routes is generated from the same config
// (masters/openapi.js), so the spec cannot drift from the validator.
//
//   GET    /                 list (page, pageSize, sort, q, isActive, filters)
//   GET    /:id
//   POST   /                 create
//   PUT    /:id              update (whole record + rowVersion; 409 STALE_WRITE on mismatch)
//   POST   /:id/activate     { rowVersion }
//   POST   /:id/deactivate   { rowVersion }    (never a hard delete)
const { createRouter } = require('@cbp/common/http/createRouter');
const { validate } = require('@cbp/common/validate');

/**
 * @param {object} o
 * @param {ReturnType<import('./createMasterService').createMasterService>} o.service
 * @param {Array<Function>} o.readGuard  middleware chain for reads (authenticate, tenantContext, authorize)
 * @param {Array<Function>} [o.createGuard] middleware chain for POST /; required with editGuard
 * @param {Array<Function>} [o.editGuard] middleware chain for changes; omit for read-only routers
 * @param {(router: import('express').Router) => void} [o.extend] extra (sub-resource) routes, mounted first
 */
function createMasterRouter({ service, readGuard, createGuard, editGuard, extend }) {
  const { schemas } = service.config;
  const router = createRouter();
  if (extend) extend(router);

  router.get('/', ...readGuard, validate(schemas.list), async (req, res) => {
    res.status(200).json(await service.list(req.ctx, req.query));
  });
  router.get('/:id', ...readGuard, validate(schemas.get), async (req, res) => {
    res.status(200).json(await service.get(req.ctx, req.params.id));
  });
  if (!editGuard) return router;
  if (!createGuard) throw new Error('createMasterRouter: createGuard is required with editGuard');

  router.post('/', ...createGuard, validate(schemas.create), async (req, res) => {
    res.status(201).json(await service.create(req.ctx, req.body));
  });
  router.put('/:id', ...editGuard, validate(schemas.update), async (req, res) => {
    res.status(200).json(await service.update(req.ctx, req.params.id, req.body));
  });
  router.post('/:id/activate', ...editGuard, validate(schemas.toggle), async (req, res) => {
    res.status(200).json(await service.setActive(req.ctx, req.params.id, req.body, true));
  });
  router.post('/:id/deactivate', ...editGuard, validate(schemas.toggle), async (req, res) => {
    res.status(200).json(await service.setActive(req.ctx, req.params.id, req.body, false));
  });
  return router;
}

module.exports = { createMasterRouter };
