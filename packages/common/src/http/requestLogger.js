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
    const line = (status, aborted) => ({
      requestId: req.id,
      tenantId: req.ctx ? req.ctx.tenantId : undefined,
      principal: principalOf(req.ctx),
      method: req.method,
      route: req.route && req.route.path ? `${req.routerBase || ''}${req.route.path}` : 'unmatched',
      status,
      latencyMs: Number((process.hrtime.bigint() - start) / 1000000n),
      ...(aborted ? { aborted: true } : {}),
    });
    // 'close' always fires: after 'finish' for a normal response, alone when the client left
    // first (A5.9). An abandoned request is logged too, as 499, so slow paths are visible.
    res.once('close', () => {
      if (res.writableFinished) log.info('request', line(res.statusCode, false));
      else log.info('request', line(499, true));
    });
    next();
  };
}

module.exports = { requestLogger };
