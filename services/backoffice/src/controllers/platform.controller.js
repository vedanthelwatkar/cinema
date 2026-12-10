'use strict';
const service = require('../services/platform.service');

function createPlatformController(env) {
  return {
    async create(req, res) {
      res.status(201).json(await service.createTenant(req.ctx, req.body, { env }));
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
