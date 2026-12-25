'use strict';
const service = require('../services/platform.service');

function createPlatformController({ env, throttle }) {
  return {
    async create(req, res) {
      res.status(201).json(await service.createTenant(req.ctx, req.body, { env }));
    },
    async setAdminPassword(req, res) {
      await service.setTenantAdminPassword(req.ctx, req.params.id, req.body, { env });
      throttle.clearAccount(req.body.email);
      res.status(204).end();
    },
    async list(req, res) {
      res.status(200).json(await service.listTenants(req.ctx, req.query));
    },
    async get(req, res) {
      res.status(200).json(await service.getTenant(req.ctx, req.params.id));
    },
  };
}

module.exports = { createPlatformController };
