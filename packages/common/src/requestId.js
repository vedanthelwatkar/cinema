'use strict';
const { randomUUID } = require('node:crypto');

const SAFE = /^[A-Za-z0-9_-]{8,64}$/;

/** Accept an inbound X-Request-Id only if it is safe to log/echo; otherwise mint one. */
function requestId() {
  return function requestIdMiddleware(req, res, next) {
    const inbound = req.get('x-request-id');
    req.id =
      typeof inbound === 'string' && SAFE.test(inbound) ? inbound : `req_${randomUUID().replace(/-/g, '')}`;
    res.set('X-Request-Id', req.id);
    next();
  };
}

module.exports = { requestId, SAFE_REQUEST_ID: SAFE };
