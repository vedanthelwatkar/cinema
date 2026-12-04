'use strict';
const service = require('../services/platform.service');

function createPlatformController(env) {
  const withCost = (ctx) => ({ ...ctx, bcryptCost: env.BCRYPT_COST });
  return {
    async create(req, res) {
      res.status(201).json(await service.createTenant(withCost(req.ctx), req.body));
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
