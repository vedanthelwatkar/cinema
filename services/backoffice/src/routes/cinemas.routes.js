'use strict';
// /api/admin/cinemas — Cinema on the generic master router (module Cinemas, cinema-scoped) plus
// the operating-hours sub-resource. OpenAPI generated from the same config (src/openapi.js).
const Joi = require('joi');
const { validate } = require('@cbp/common/validate');
const { authorize } = require('@cbp/common/auth/middleware');
const { ACTIONS } = require('@cbp/common/constants');
const { createMasterService } = require('../masters/createMasterService');
const { createMasterRouter } = require('../masters/createMasterRouter');
const { CINEMA } = require('../masters/cinemaMasters');
const { createCinemaHours } = require('../services/cinemaHours.service');
const f = require('../masters/fields');

const HHMM = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const time = () => Joi.string().pattern(HHMM, 'HH:MM (24h)');

const operatingHours = {
  params: { id: f.id().required() },
  body: {
    rowVersion: f.rowVersion(),
    items: Joi.array()
      .items(
        Joi.object({
          dayOfWeek: Joi.number().integer().min(1).max(7).required().description('ISO weekday, 1 = Monday'),
          isClosed: Joi.boolean().default(false),
          opensAt: time().when('isClosed', {
            is: true,
            then: Joi.valid(null).default(null),
            otherwise: Joi.required(),
          }),
          closesAt: time()
            .when('isClosed', { is: true, then: Joi.valid(null).default(null), otherwise: Joi.required() })
            .invalid(Joi.ref('opensAt'))
            .messages({ 'any.invalid': '"closesAt" must differ from "opensAt"' }),
        }),
      )
      .max(7)
      .unique('dayOfWeek')
      .required(),
  },
};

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

module.exports = { mountCinemas, operatingHours };
