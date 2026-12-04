'use strict';
// /api/admin/masters/<key> — tenant masters on the generic pattern (Masters:read / Masters:edit).
// Their OpenAPI is generated from the configs: see src/openapi.js (no annotations here).
const Joi = require('joi');
const { validate } = require('@cbp/common/validate');
const { authorize } = require('@cbp/common/auth/middleware');
const { MODULES, ACTIONS } = require('@cbp/common/constants');
const { createMasterService } = require('../masters/createMasterService');
const { createMasterRouter } = require('../masters/createMasterRouter');
const { TENANT_MASTERS } = require('../masters/tenantMasters');
const { createFilmTerritoryStates } = require('../services/filmTerritory.service');
const f = require('../masters/fields');

const filmTerritoryStates = {
  params: { id: f.id().required() },
  body: {
    rowVersion: f.rowVersion(),
    stateIds: Joi.array().items(f.id()).max(100).unique().required(),
  },
};

/** Mounts every tenant master router on `app` under /api/admin/masters. Returns the services. */
function mountTenantMasters(app, { authenticate, tenantContext }) {
  const services = {};
  for (const config of TENANT_MASTERS) {
    const service = createMasterService(config);
    services[config.key] = service;
    const readGuard = [authenticate, tenantContext, authorize(config.module, ACTIONS.read)];
    const editGuard = [authenticate, tenantContext, authorize(config.module, ACTIONS.edit)];
    let extend;
    if (config.key === 'film-territories') {
      const states = createFilmTerritoryStates(service);
      extend = (router) => {
        router.get(
          '/:id/states',
          ...readGuard,
          validate({ params: filmTerritoryStates.params }),
          async (req, res) => {
            res.status(200).json(await states.get(req.ctx, req.params.id));
          },
        );
        router.put('/:id/states', ...editGuard, validate(filmTerritoryStates), async (req, res) => {
          res.status(200).json(await states.replace(req.ctx, req.params.id, req.body));
        });
      };
    }
    app.use(
      `/api/admin/masters/${config.key}`,
      createMasterRouter({ service, readGuard, editGuard, extend }),
    );
  }
  return services;
}

module.exports = { mountTenantMasters, filmTerritoryStates, MODULE: MODULES.Masters };
