'use strict';
// /api/admin/cinemas — Cinema on the generic master router (module Cinemas, cinema-scoped) plus
// the operating-hours sub-resource (OpenAPI in src/openapi.js) and the seat rules (D83) from a
// route table (OpenAPI from the same Joi schemas, cinemasOpenApi()).
const { validate } = require('@cbp/common/validate');
const { authorize } = require('@cbp/common/auth/middleware');
const { ACTIONS, MODULES } = require('@cbp/common/constants');
const { createMasterService } = require('../masters/createMasterService');
const { createMasterRouter } = require('../masters/createMasterRouter');
const { CINEMA } = require('../masters/cinemaMasters');
const { routeTable } = require('@cbp/common/http/routeTable');
const { createCinemaHours } = require('../services/cinemaHours.service');
const { createCinemaSeatRules } = require('../services/cinemaSeatRules.service');
const { operatingHours, seatChannelRules, houseReleaseRules } = require('../validators/cinemas.validators');

const BASE = '/api/admin/cinemas';
const C = MODULES.Cinemas;

function seatRulesTable(rules) {
  return routeTable({
    base: BASE,
    tag: 'Cinemas',
    routes: [
      {
        method: 'get',
        path: '/:id/seat-channel-rules',
        perm: [C, ACTIONS.read],
        schema: seatChannelRules.get,
        operationId: 'getSeatChannelRules',
        summary: 'Seat channel rules (block a scope ONLINE or at the POS), with the cinema rowVersion',
        response: 'SeatChannelRules',
        handler: (req) => rules.getChannelRules(req.ctx, req.params.id),
      },
      {
        method: 'put',
        path: '/:id/seat-channel-rules',
        perm: [C, ACTIONS.edit],
        schema: seatChannelRules.put,
        operationId: 'replaceSeatChannelRules',
        summary:
          'Replace the seat channel rules; send the cinema rowVersion. Scope: cinema, screen, seat category or one seat (screen + seatLabel)',
        response: 'SeatChannelRules',
        conflict: 'STALE_WRITE',
        handler: (req) => rules.replaceChannelRules(req.ctx, req.params.id, req.body),
      },
      {
        method: 'get',
        path: '/:id/house-release-rules',
        perm: [C, ACTIONS.read],
        schema: houseReleaseRules.get,
        operationId: 'getHouseReleaseRules',
        summary: 'House-seat release rules, with the cinema rowVersion',
        response: 'HouseReleaseRules',
        handler: (req) => rules.getReleaseRules(req.ctx, req.params.id),
      },
      {
        method: 'put',
        path: '/:id/house-release-rules',
        perm: [C, ACTIONS.edit],
        schema: houseReleaseRules.put,
        operationId: 'replaceHouseReleaseRules',
        summary:
          'Replace the house-seat release rules; send the cinema rowVersion. Dates are cinema-local and inclusive',
        response: 'HouseReleaseRules',
        conflict: 'STALE_WRITE',
        handler: (req) => rules.replaceReleaseRules(req.ctx, req.params.id, req.body),
      },
    ],
  });
}

const nint = { type: 'integer', nullable: true };
const nstr = { type: 'string', nullable: true };
const ndate = { type: 'string', format: 'date', nullable: true };
const obj = (properties) => ({ type: 'object', required: Object.keys(properties), properties });
const listOf = (name) =>
  obj({
    items: { type: 'array', items: { $ref: `#/components/schemas/${name}` } },
    rowVersion: { type: 'string' },
  });
const SCHEMAS = {
  SeatChannelRule: obj({
    screenId: nint,
    seatCategoryId: nint,
    seatLabel: nstr,
    blockFor: { type: 'string', enum: ['ONLINE', 'POS'] },
    note: nstr,
  }),
  SeatChannelRules: listOf('SeatChannelRule'),
  HouseReleaseRule: obj({
    screenId: nint,
    releaseMinutesBeforeShow: { type: 'integer' },
    daysOfWeek: { type: 'array', items: { type: 'integer' } },
    fromDate: ndate,
    toDate: ndate,
    note: nstr,
  }),
  HouseReleaseRules: listOf('HouseReleaseRule'),
};

function mountCinemas(app, { authenticate, tenantContext }) {
  const service = createMasterService(CINEMA);
  const readers = [CINEMA.module, ...CINEMA.readableWith];
  const readGuard = [authenticate, tenantContext, authorize.any(readers, ACTIONS.read)];
  const createGuard = [authenticate, tenantContext, authorize(CINEMA.module, ACTIONS.create)];
  const editGuard = [authenticate, tenantContext, authorize(CINEMA.module, ACTIONS.edit)];
  const hoursGuard = [authenticate, tenantContext, authorize(CINEMA.module, ACTIONS.read)];
  const hours = createCinemaHours(service);
  seatRulesTable(createCinemaSeatRules(service)).mount(app, { authenticate, tenantContext });
  const extend = (router) => {
    router.get(
      '/:id/operating-hours',
      ...hoursGuard,
      validate({ params: operatingHours.params }),
      async (req, res) => {
        res.status(200).json(await hours.get(req.ctx, req.params.id));
      },
    );
    router.put('/:id/operating-hours', ...editGuard, validate(operatingHours), async (req, res) => {
      res.status(200).json(await hours.replace(req.ctx, req.params.id, req.body));
    });
  };
  app.use(BASE, createMasterRouter({ service, readGuard, createGuard, editGuard, extend }));
  return service;
}

/** OpenAPI for the seat-rule sub-resources (src/openapi.js adds the master and hours paths). */
function cinemasOpenApi() {
  return { paths: seatRulesTable({}).openapi(), schemas: SCHEMAS };
}

module.exports = { mountCinemas, cinemasOpenApi };
