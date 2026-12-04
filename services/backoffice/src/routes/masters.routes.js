'use strict';
// Generic-pattern master routes. Their OpenAPI is generated from the configs (src/openapi.js).
//   /api/admin/masters/<key>           tenant masters (Masters:read / Masters:edit)
//   /api/admin/global-masters/<key>    global masters, read-only, any signed-in staff user
//   /api/admin/platform/masters/<key>  global masters, platform admins only (Bypass, audited)
const Joi = require('joi');
const { validate } = require('@cbp/common/validate');
const { authorize, requirePlatformAdmin } = require('@cbp/common/auth/middleware');
const { MODULES, ACTIONS } = require('@cbp/common/constants');
const { createMasterService } = require('../masters/createMasterService');
const { createMasterRouter } = require('../masters/createMasterRouter');
const { TENANT_MASTERS } = require('../masters/tenantMasters');
const { GLOBAL_MASTERS } = require('../masters/globalMasters');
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

/** Global masters: staff read them for forms; only platform admins change them. */
function mountGlobalMasters(app, { authenticate, tenantContext }) {
  for (const config of GLOBAL_MASTERS) {
    const service = createMasterService(config);
    app.use(
      `/api/admin/global-masters/${config.key}`,
      createMasterRouter({ service, readGuard: [authenticate, tenantContext, authorize.self()] }),
    );
    const platform = [authenticate, tenantContext, requirePlatformAdmin()];
    app.use(
      `/api/admin/platform/masters/${config.key}`,
      createMasterRouter({ service, readGuard: platform, editGuard: platform }),
    );
  }
}

module.exports = { mountTenantMasters, mountGlobalMasters, filmTerritoryStates, MODULE: MODULES.Masters };
