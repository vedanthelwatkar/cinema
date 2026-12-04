'use strict';
// One JSON line per request: requestId, tenantId, principal, method, route pattern, status, latency.
// Never bodies, never raw URLs (ids/tokens in paths stay out of logs).
const { logger } = require('../logger');

function principalOf(ctx) {
  if (!ctx) return undefined;
  const id = ctx.userId || ctx.customerId || ctx.partnerId;
  return ctx.principalType && id ? `${ctx.principalType}:${id}` : undefined;
}

function requestLogger({ log = logger } = {}) {
  return function requestLoggerMiddleware(req, res, next) {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const route = req.route && req.route.path ? `${req.routerBase || ''}${req.route.path}` : 'unmatched';
      log.info('request', {
        requestId: req.id,
        tenantId: req.ctx ? req.ctx.tenantId : undefined,
        principal: principalOf(req.ctx),
        method: req.method,
        route,
        status: res.statusCode,
        latencyMs: Number((process.hrtime.bigint() - start) / 1000000n),
      });
    });
    next();
  };
}

module.exports = { requestLogger };
