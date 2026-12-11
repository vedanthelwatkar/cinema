'use strict';
// /api/admin/cinemas — Cinema on the generic master router (module Cinemas, cinema-scoped) plus
// the operating-hours sub-resource. OpenAPI generated from the same config (src/openapi.js).
const { validate } = require('@cbp/common/validate');
const { authorize } = require('@cbp/common/auth/middleware');
const { ACTIONS } = require('@cbp/common/constants');
const { createMasterService } = require('../masters/createMasterService');
const { createMasterRouter } = require('../masters/createMasterRouter');
const { CINEMA } = require('../masters/cinemaMasters');
const { createCinemaHours } = require('../services/cinemaHours.service');
const { operatingHours } = require('../validators/cinemas.validators');

function mountCinemas(app, { authenticate, tenantContext }) {
  const service = createMasterService(CINEMA);
  const readGuard = [authenticate, tenantContext, authorize(CINEMA.module, ACTIONS.read)];
  const editGuard = [authenticate, tenantContext, authorize(CINEMA.module, ACTIONS.edit)];
  const hours = createCinemaHours(service);
  const extend = (router) => {
    router.get(
      '/:id/operating-hours',
      ...readGuard,
      validate({ params: operatingHours.params }),
      async (req, res) => {
        res.status(200).json(await hours.get(req.ctx, req.params.id));
      },
    );
    router.put('/:id/operating-hours', ...editGuard, validate(operatingHours), async (req, res) => {
      res.status(200).json(await hours.replace(req.ctx, req.params.id, req.body));
    });
  };
  app.use('/api/admin/cinemas', createMasterRouter({ service, readGuard, editGuard, extend }));
  return service;
}

module.exports = { mountCinemas };
