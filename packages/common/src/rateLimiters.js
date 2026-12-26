'use strict';
// In-memory, per-process limits (no Redis; see tenancy-and-security.md → Rate limiting).
// req.ip is correct only because app.set('trust proxy', env.TRUST_PROXY).
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { principalKeyOf } = require('./principalKey');
const { RateLimitedError } = require('./errors');

const MAX_KEYS = 50000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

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
  requestWasSuccessful,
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
    ...(requestWasSuccessful ? { requestWasSuccessful } : {}),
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
/** Auth routes: `limit` requests / 15 minutes per IP (account lockout lives in the User row). */
const authLimiter = (opts = {}) => limiter({ windowMs: 15 * MIN, limit: 30, ...opts });
/**
 * D87: refused logins / 15 minutes per IP. A successful login is not counted (an office shares one
 * address), nor is a 5xx: a busy server is not a failed guess. Nor is a 429 (D96): no password was
 * checked, and one person retrying during their wait must not use up the whole office's budget.
 */
const loginLimiter = (opts = {}) =>
  authLimiter({
    limit: 100,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) =>
      res.statusCode < 400 || res.statusCode === 429 || res.statusCode >= 500,
    ...opts,
  });
/** The principal a request runs as (`staff:5`, `customer:9`, `partner:2`), else its IP. */
function principalKey(req) {
  // ipKeyGenerator groups an IPv6 client's /56, so rotating addresses doesn't reset the count.
  return principalKeyOf(req.ctx) || `ip:${addressKey(req)}`;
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

/** 30 changes of the own password / hour per principal: each one guesses the current one. */
const changePasswordLimiter = (opts = {}) =>
  limiter({
    windowMs: 60 * MIN,
    limit: 30,
    keyGenerator: principalKey,
    ...opts,
  });

/** 200 staff-user creations, edits and password resets / hour per principal: enough to add a new cinema's staff. */
const userWriteLimiter = (opts = {}) =>
  limiter({
    windowMs: 60 * MIN,
    limit: 200,
    keyGenerator: principalKey,
    ...opts,
  });

/**
 * A2: 30 of those answers / hour per principal that tell something. Email is unique platform-wide (D13), so a 409
 * tells an admin that somebody else's address exists somewhere; and a 400 on a body with the caller's current
 * password (to change the own email) can be a wrong guess of it. Saved users and other form errors don't count.
 */
const userProbeLimiter = (opts = {}) =>
  limiter({
    windowMs: 60 * MIN,
    limit: 30,
    keyGenerator: principalKey,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) =>
      res.statusCode !== 409 && !(res.statusCode === 400 && req.body?.currentPassword),
    ...opts,
  });

/** New guest sessions / hour per IP (D113). Generous: a phone network puts many people behind one address. */
const guestSessionLimiter = (opts = {}) => limiter({ windowMs: 60 * MIN, limit: 300, ...opts });

/** 20 seat holds / 10 minutes per buyer. Mount after authenticate + tenantContext. */
const holdLimiter = (opts = {}) =>
  limiter({ windowMs: 10 * MIN, limit: 20, keyGenerator: principalKey, ...opts });

/**
 * Refused voucher codes, so that nobody finds one by trying: 10 / 10 minutes per buyer, and 100 / hour per address,
 * because a new guest session costs nothing. A code that is accepted doesn't count.
 */
const refusedVouchers = {
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.statusCode !== 422,
};
const voucherLimiters = (opts = {}) => [
  limiter({ windowMs: 60 * MIN, limit: 100, ...refusedVouchers, ...opts.address }),
  limiter({ windowMs: 10 * MIN, limit: 10, keyGenerator: principalKey, ...refusedVouchers, ...opts.buyer }),
];

/** 60 questions about payments / minute per buyer: a waiting page asks every 3 seconds. */
const paymentLimiter = (opts = {}) =>
  limiter({ windowMs: MIN, limit: 60, keyGenerator: principalKey, ...opts });

/** 300 public show lists / minute per IP: each one counts the free seats of a page of shows. */
const browseLimiter = (opts = {}) => limiter({ windowMs: MIN, limit: 300, ...opts });

/** 3000 gateway messages / minute per IP: those of every company come from the gateway's few addresses. */
const webhookFloodLimiter = (opts = {}) => limiter({ windowMs: MIN, limit: 3000, ...opts });
/**
 * 60 refused messages / minute per IP and account address. Per account, because one company with a wrong key must not
 * shut the gateway's address out for all the others.
 */
const webhookRefusalLimiter = (opts = {}) =>
  limiter({
    windowMs: MIN,
    limit: 60,
    // What can't be an account counts together, or every invented text would have a limit of its own.
    keyGenerator: (req) => {
      const account = String(req.params.accountId).toLowerCase();
      return `${addressKey(req)}:${UUID.test(account) ? account : 'none'}`;
    },
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => res.statusCode !== 401,
    ...opts,
  });
/** 600 refused messages / minute per IP over all accounts: somebody who invents account addresses. */
const webhookGuessLimiter = (opts = {}) =>
  limiter({
    windowMs: MIN,
    limit: 600,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => res.statusCode !== 401,
    ...opts,
  });

/** One key per client address; an IPv6 client's whole /56 counts as one. */
const addressKey = (req) => ipKeyGenerator(req.ip);

module.exports = {
  guestSessionLimiter,
  holdLimiter,
  voucherLimiters,
  paymentLimiter,
  webhookFloodLimiter,
  webhookRefusalLimiter,
  webhookGuessLimiter,
  browseLimiter,
  addressKey,
  globalLimiter,
  authLimiter,
  loginLimiter,
  uploadLimiter,
  changePasswordLimiter,
  userWriteLimiter,
  userProbeLimiter,
  BoundedMemoryStore,
  MAX_KEYS,
};
