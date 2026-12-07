'use strict';
// In-memory, per-process limits (no Redis; see tenancy-and-security.md → Rate limiting).
// req.ip is correct only because app.set('trust proxy', env.TRUST_PROXY).
const { rateLimit } = require('express-rate-limit');
const { RateLimitedError } = require('./errors');

function limiter({ windowMs, limit, keyGenerator, skipSuccessfulRequests = false }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skipSuccessfulRequests,
    keyGenerator,
    handler: (req, res, next) => next(new RateLimitedError()),
  });
}

const MIN = 60 * 1000;

/** 300 requests / minute per IP. */
const globalLimiter = (opts = {}) => limiter({ windowMs: MIN, limit: 300, ...opts });
/** 30 login attempts / 15 minutes per IP (account lockout lives in the User row). */
const loginLimiter = (opts = {}) => limiter({ windowMs: 15 * MIN, limit: 30, ...opts });
/** 60 uploads / hour per authenticated user. Mount after authenticate. */
const uploadLimiter = (opts = {}) =>
  limiter({
    windowMs: 60 * MIN,
    limit: 60,
    keyGenerator: (req) => `user:${req.ctx && req.ctx.userId}`,
    ...opts,
  });

module.exports = { globalLimiter, loginLimiter, uploadLimiter };
