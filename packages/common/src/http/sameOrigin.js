'use strict';
// A7: cookie-only endpoints (refresh, logout) can be posted by a plain HTML form from a sibling
// subdomain: SameSite=Strict treats it as same-site, and a form POST needs no CORS preflight.
// Requiring a JSON content type forces a preflight for any cross-origin page, and the Origin
// header must be one of the allowed origins (browsers always send it on POST).
const { ForbiddenError } = require('../errors');

/**
 * @param {string[]} allowedOrigins env.CORS_ALLOWED_ORIGINS_LIST
 * @returns {import('express').RequestHandler}
 */
function sameOriginOnly(allowedOrigins) {
  const allowed = new Set(allowedOrigins || []);
  return (req, res, next) => {
    const origin = req.get('Origin');
    if (!req.is('application/json') || !origin || !allowed.has(origin))
      return next(new ForbiddenError('This request must come from the admin app.'));
    return next();
  };
}

module.exports = { sameOriginOnly };
