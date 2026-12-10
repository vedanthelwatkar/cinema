'use strict';
// In-memory, per-process limits (no Redis; see tenancy-and-security.md → Rate limiting).
// req.ip is correct only because app.set('trust proxy', env.TRUST_PROXY).
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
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
/** The principal a request runs as (`staff:5`, `customer:9`, `partner:2`), else its IP. */
function principalKey(req) {
  const c = req.ctx;
  const id = c && (c.userId || c.customerId || c.partnerId);
  // ipKeyGenerator groups an IPv6 client's /56, so rotating addresses doesn't reset the count.
  return c && c.principalType && id ? `${c.principalType}:${id}` : `ip:${ipKeyGenerator(req.ip)}`;
}

/**
 * 60 uploads / hour per principal. Mount after authenticate + tenantContext; a request without
 * a principal is counted per IP, never in one shared bucket (R13).
 */
const uploadLimiter = (opts = {}) =>
  limiter({
    windowMs: 60 * MIN,
    limit: 60,
    keyGenerator: principalKey,
    ...opts,
  });

/**
 * A2: 30 staff-user creations or edits / hour per principal. Email is unique platform-wide
 * (D13), so a 409 on someone else's address tells an admin it exists somewhere; this caps how
 * fast that can be probed. Mount after authenticate + tenantContext.
 */
const userWriteLimiter = (opts = {}) =>
  limiter({
    windowMs: 60 * MIN,
    limit: 30,
    keyGenerator: principalKey,
    ...opts,
  });

module.exports = { globalLimiter, loginLimiter, uploadLimiter, userWriteLimiter };
