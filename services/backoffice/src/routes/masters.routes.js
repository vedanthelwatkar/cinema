'use strict';
// Generic-pattern master routes. Their OpenAPI is generated from the configs (src/openapi.js).
//   /api/admin/masters/<key>           tenant masters (Masters:read / Masters:edit)
//   /api/admin/global-masters/<key>    global masters, read-only, any signed-in staff user
//   /api/admin/platform/masters/<key>  global masters, platform admins only (Bypass, audited)
const Joi = require('joi');
const { validate } = require('@cbp/common/validate');
const { NotFoundError } = require('@cbp/common/errors');
const { authorize, requirePlatformAdmin } = require('@cbp/common/auth/middleware');
const { MODULES, ACTIONS, GST_REGISTRATION_TYPES, COMPANY_DOCUMENT_TYPES } = require('@cbp/common/constants');
const india = require('@cbp/common/india');
const { createMasterService } = require('../masters/createMasterService');
const { createMasterRouter } = require('../masters/createMasterRouter');
const { TENANT_MASTERS } = require('../masters/tenantMasters');
const { GLOBAL_MASTERS } = require('../masters/globalMasters');
const { COMPANY, BRAND } = require('../masters/companyMasters');
const { DISTRIBUTOR, PERSON } = require('../masters/movieMasters');
const { createFilmTerritoryStates } = require('../services/filmTerritory.service');
const { createCompanyService, contentDisposition } = require('../services/company.service');
const fs = require('fs');
const fsp = require('fs/promises');
const { pipeline } = require('stream/promises');
const f = require('../masters/fields');

const filmTerritoryStates = {
  params: { id: f.id().required() },
  body: {
    rowVersion: f.rowVersion(),
    stateIds: Joi.array().items(f.id()).max(100).unique().required(),
  },
};

const tab = (item, max, unique) => ({
  params: { id: f.id().required() },
  body: {
    rowVersion: f.rowVersion(),
    items: Joi.array()
      .items(Joi.object(item))
      .max(max)
      .unique((a, b) => unique.some((k) => a[k] === b[k]))
      .required(),
  },
});

/** Company tabs (PUT /companies/:id/<tab>): each replaces its rows in one transaction. */
const companyTabs = {
  gst: tab(
    {
      stateId: f.id().required(),
      gstin: Joi.string().trim().uppercase().pattern(india.GSTIN, 'GSTIN').required(),
      registrationType: Joi.string()
        .valid(...Object.values(GST_REGISTRATION_TYPES))
        .required(),
      registeredOn: f.isoDate().allow(null),
      isActive: Joi.boolean().default(true),
    },
    40,
    ['stateId', 'gstin'],
  ),
  contacts: tab(
    {
      name: f.name(150).required(),
      designation: f.text(100),
      email: f.email().allow(null),
      phone: f.phone().allow(null),
      mobile: f.phone().allow(null),
      isPrimary: Joi.boolean().default(false),
    },
    20,
    [],
  ),
  documents: tab(
    {
      documentType: Joi.string()
        .valid(...Object.values(COMPANY_DOCUMENT_TYPES))
        .required(),
      filePath: Joi.string().max(200).required(),
      fileName: f.name(150).required(), // visible characters only: U+202E would spoof it (A3.7)
      expiresOn: f.isoDate().allow(null),
      isActive: Joi.boolean().default(true),
    },
    30,
    ['filePath'],
  ),
};
const documentDownload = { params: { id: f.id().required(), documentId: f.id().required() } };

function companyRoutes(service, { readGuard, editGuard, uploadRoot }) {
  const company = createCompanyService(service, { uploadRoot });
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
        // Streamed by hand: Express's sendFile forces the app's ETag setting and checks dotfiles
        // on every ancestor of UPLOAD_ROOT. The stored path is already validated (hex name in the
        // tenant's folder), and a no-store document gets no ETag / Last-Modified (A24).
        let size;
        try {
          size = (await fsp.stat(abs)).size;
        } catch (err) {
          if (err.code === 'ENOENT') throw new NotFoundError();
          throw err;
        }
        res.set({
          'Content-Type': 'application/pdf',
          'Content-Length': String(size),
          'Content-Disposition': contentDisposition(fileName),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        });
        await pipeline(fs.createReadStream(abs), res);
      },
    );
  };
}

/** Mounts every tenant master router on `app` under /api/admin/masters. Returns the services. */
function mountTenantMasters(app, { authenticate, tenantContext, env }) {
  const services = {};
  for (const config of [...TENANT_MASTERS, COMPANY, BRAND, DISTRIBUTOR, PERSON]) {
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
    if (config.key === 'companies')
      extend = companyRoutes(service, { readGuard, editGuard, uploadRoot: env.UPLOAD_ROOT });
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

module.exports = {
  mountTenantMasters,
  mountGlobalMasters,
  filmTerritoryStates,
  companyTabs,
  documentDownload,
  MODULE: MODULES.Masters,
};
