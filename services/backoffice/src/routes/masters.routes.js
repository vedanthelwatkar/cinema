'use strict';
// Generic-pattern master routes. Their OpenAPI is generated from the configs (src/openapi.js).
//   /api/admin/masters/<key>           tenant masters (Masters:read / create / edit)
//   /api/admin/global-masters/<key>    global masters, read-only, any signed-in staff user
//   /api/admin/platform/masters/<key>  global masters, platform admins only (Bypass, audited)
const { validate } = require('@cbp/common/validate');
const { authorize, requirePlatformAdmin } = require('@cbp/common/auth/middleware');
const { uploadLimiter } = require('@cbp/common/rateLimiters');
const { MODULES, ACTIONS } = require('@cbp/common/constants');
const { filmTerritoryStates, companyTabs, documentDownload } = require('../validators/masters.validators');
const { createMasterService } = require('../masters/createMasterService');
const { createMasterRouter } = require('../masters/createMasterRouter');
const { TENANT_MASTERS } = require('../masters/tenantMasters');
const { GLOBAL_MASTERS } = require('../masters/globalMasters');
const { COMPANY, BRAND } = require('../masters/companyMasters');
const { DISTRIBUTOR, PERSON } = require('../masters/movieMasters');
const { createFilmTerritoryStates } = require('../services/filmTerritory.service');
const { createSeatCategoryIcon } = require('../services/seatCategoryIcon.service');
const { uploadMiddleware, uploadRoots } = require('@cbp/common/upload');
const { seatCategoryIcon } = require('../validators/masters.validators');
const { createCompanyService } = require('../services/company.service');
const { sendPdf } = require('../http/sendPdf');

function companyRoutes(service, { readGuard, editGuard, roots }) {
  const company = createCompanyService(service, { roots });
  return (router) => {
    for (const [name, schema] of Object.entries(companyTabs)) {
      router.get(`/:id/${name}`, ...readGuard, validate({ params: schema.params }), async (req, res) => {
        res.status(200).json(await company.get(req.ctx, name, req.params.id));
      });
      router.put(`/:id/${name}`, ...editGuard, validate(schema), async (req, res) => {
        res.status(200).json(await company.replace(req.ctx, name, req.params.id, req.body));
      });
    }
    // Masters:edit, not read: the files are PAN/GST/bank scans (D37, Q20).
    router.get(
      '/:id/documents/:documentId/download',
      ...editGuard,
      validate(documentDownload),
      async (req, res) => {
        const { abs, fileName } = await company.documentFile(req.ctx, req.params.id, req.params.documentId);
        await sendPdf(res, abs, fileName);
      },
    );
  };
}

/** Which states a (shared) film territory covers, per company: Masters:read / Masters:edit. */
function mountFilmTerritoryStates(app, { authenticate, tenantContext }) {
  const states = createFilmTerritoryStates();
  const path = '/api/admin/masters/film-territories/:id/states';
  const guard = (action) => [authenticate, tenantContext, authorize(MODULES.Masters, action)];
  app.get(
    path,
    ...guard(ACTIONS.read),
    validate({ params: filmTerritoryStates.params }),
    async (req, res) => {
      res.status(200).json(await states.get(req.ctx, req.params.id));
    },
  );
  app.put(path, ...guard(ACTIONS.edit), validate(filmTerritoryStates), async (req, res) => {
    res.status(200).json(await states.replace(req.ctx, req.params.id, req.body));
  });
}

/** Mounts every tenant master router on `app` under /api/admin/masters. Returns the services. */
function mountTenantMasters(app, { authenticate, tenantContext, env, limits = {} }) {
  mountFilmTerritoryStates(app, { authenticate, tenantContext });
  const services = {};
  for (const config of [...TENANT_MASTERS, COMPANY, BRAND, DISTRIBUTOR, PERSON]) {
    const service = createMasterService(config);
    services[config.key] = service;
    const readers = [config.module, ...(config.readableWith || [])];
    const readGuard = [authenticate, tenantContext, authorize.any(readers, ACTIONS.read)];
    const createGuard = [authenticate, tenantContext, authorize(config.module, ACTIONS.create)];
    const editGuard = [authenticate, tenantContext, authorize(config.module, ACTIONS.edit)];
    let extend;
    if (config.key === 'seat-categories') {
      const icon = createSeatCategoryIcon(service);
      extend = (router) => {
        router.get('/:id/icon', ...readGuard, validate(seatCategoryIcon), async (req, res) => {
          const { buffer, sha256 } = await icon.get(req.ctx, req.params.id);
          const etag = `"${sha256}"`;
          res.set({
            ETag: etag,
            'Cache-Control': 'private, no-cache',
            'X-Content-Type-Options': 'nosniff',
          });
          if (req.get('If-None-Match') === etag) return res.status(304).end();
          res.type('image/webp').status(200).send(buffer);
        });
        router.put(
          '/:id/icon',
          ...editGuard,
          uploadLimiter(limits.upload),
          validate(seatCategoryIcon),
          uploadMiddleware(1),
          async (req, res) => {
            res
              .status(200)
              .json(await icon.set(req.ctx, req.params.id, req.get('If-Match'), req.file && req.file.buffer));
          },
        );
        router.delete('/:id/icon', ...editGuard, validate(seatCategoryIcon), async (req, res) => {
          res.status(200).json(await icon.remove(req.ctx, req.params.id, req.get('If-Match')));
        });
      };
    }
    if (config.key === 'companies')
      extend = companyRoutes(service, { readGuard, editGuard, roots: uploadRoots(env) });
    app.use(
      `/api/admin/masters/${config.key}`,
      createMasterRouter({ service, readGuard, createGuard, editGuard, extend }),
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
      createMasterRouter({ service, readGuard: platform, createGuard: platform, editGuard: platform }),
    );
  }
}

module.exports = {
  mountTenantMasters,
  mountGlobalMasters,
  MODULE: MODULES.Masters,
};
