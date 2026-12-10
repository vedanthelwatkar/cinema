'use strict';
// In-memory, per-process limits (no Redis; see tenancy-and-security.md → Rate limiting).
// req.ip is correct only because app.set('trust proxy', env.TRUST_PROXY).
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { RateLimitedError } = require('./errors');

const MAX_KEYS = 50000;

/**
 * A44: express-rate-limit's MemoryStore keeps every key seen in a window, so a flood from many
 * addresses grows the heap without bound. This fixed-window store holds at most maxKeys; past it
 * the oldest windows are dropped (those clients start a fresh window: a flood from more than
 * maxKeys addresses is a distributed attack, which belongs to the proxy/firewall in front).
 */
class BoundedMemoryStore {
  constructor(maxKeys = MAX_KEYS, now = Date.now) {
    this.maxKeys = maxKeys;
    this.now = now;
    this.windows = new Map();
    this.localKeys = true;
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  live(key) {
    const w = this.windows.get(key);
    if (w && w.resetAt <= this.now()) {
      this.windows.delete(key);
      return undefined;
    }
    return w;
  }

  async get(key) {
    const w = this.live(key);
    return w ? { totalHits: w.hits, resetTime: new Date(w.resetAt) } : undefined;
  }

  async increment(key) {
    let w = this.live(key);
    if (!w) {
      w = { hits: 0, resetAt: this.now() + this.windowMs };
      this.windows.set(key, w);
      while (this.windows.size > this.maxKeys) this.windows.delete(this.windows.keys().next().value);
    }
    w.hits += 1;
    return { totalHits: w.hits, resetTime: new Date(w.resetAt) };
  }

  async decrement(key) {
    const w = this.live(key);
    if (w && w.hits > 0) w.hits -= 1;
  }

  async resetKey(key) {
    this.windows.delete(key);
  }

  async resetAll() {
    this.windows.clear();
  }

  size() {
    return this.windows.size;
  }
}

function limiter({
  windowMs,
  limit,
  keyGenerator,
  skipSuccessfulRequests = false,
  maxKeys = MAX_KEYS,
  store,
}) {
  return rateLimit({
    windowMs,
    limit,
    store: store || new BoundedMemoryStore(maxKeys),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skipSuccessfulRequests,
    keyGenerator,
    handler: (req, res, next) => next(new RateLimitedError()),
  });
}

const MIN = 60 * 1000;

/**
 * Requests / minute per IP (A44): RATE_LIMIT_PER_IP_PER_MIN, 300 by default; booking and partner
 * raise it because POS terminals and channel partners share a few NAT addresses. Partner traffic
 * gets its real limit per API key in Week 5 (docs/partner-api.md → Rate limits).
 */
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

module.exports = {
  globalLimiter,
  loginLimiter,
  uploadLimiter,
  userWriteLimiter,
  BoundedMemoryStore,
  MAX_KEYS,
};
