'use strict';
// Joi-validated configuration. Each service composes the parts it needs and calls
// loadEnv() once at boot; a bad or missing variable fails the boot with a clear list.
const path = require('node:path');
const Joi = require('joi');

const DURATION = /^(\d+)(s|m|h|d)$/;
const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 };
function durationToSeconds(value) {
  const m = DURATION.exec(value);
  if (!m) throw new Error(`Invalid duration: ${value}`);
  return Number(m[1]) * UNIT_SECONDS[m[2]];
}

const duration = () => Joi.string().pattern(DURATION, 'duration like 15m, 30d');
const absolutePath = () =>
  Joi.string().custom((v, h) => (path.isAbsolute(v) ? v : h.error('any.invalid')), 'absolute path');
const isProd = (field) => Joi.when('NODE_ENV', { is: 'production', then: field });
// A timeout may use at most a third of the idempotency abandon threshold, so a request that is
// merely slow is never treated as abandoned (packages/common/src/idempotency.js, F1).
const underStale = () =>
  Joi.number()
    .integer()
    .min(1000)
    .max(Joi.ref('IDEMPOTENCY_STALE_SECONDS', { adjust: (s) => Math.floor((s * 1000) / 3) }));

const parts = {
  base: {
    NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
    PORT: Joi.number().integer().min(1).max(65535).required(),
    LOG_LEVEL: Joi.string().valid('error', 'warn', 'info', 'http', 'debug').default('info'),
    // Number of trusted reverse-proxy hops (req.ip). Node ports must not be exposed directly.
    TRUST_PROXY: Joi.number().integer().min(0).max(5).default(1),
    // Comma-separated. Production needs at least one real origin, no wildcard and no "null" (R11): the
    // .allow('') of other environments must not reach production.
    CORS_ALLOWED_ORIGINS: Joi.when('NODE_ENV', {
      is: 'production',
      then: Joi.string()
        .required()
        .pattern(/[^\s,]/, 'at least one origin')
        .pattern(/\*/, { invert: true, name: 'no wildcard' })
        // "null" is the origin of sandboxed iframes and file:// pages, never a real client.
        .pattern(/(^|,)\s*null\s*(,|$)/i, { invert: true, name: 'no null origin' }),
      otherwise: Joi.string().allow('').default(''),
    }),
    // An IN_PROGRESS idempotency key older than this is treated as abandoned and reclaimed.
    IDEMPOTENCY_STALE_SECONDS: Joi.number().integer().min(30).max(3600).default(300),
    // Whole-request (Node http server), per-statement (DB) and outbound-call (gateway, SMTP)
    // timeouts. Each must stay well under the abandon threshold: enforced here at boot.
    HTTP_REQUEST_TIMEOUT_MS: underStale().default(30000),
    DB_REQUEST_TIMEOUT_MS: underStale().default(30000),
    OUTBOUND_TIMEOUT_MS: underStale().default(15000),
  },
  db: {
    DB_HOST: Joi.string().required(),
    DB_PORT: Joi.number().integer().min(1).max(65535).default(1433),
    DB_NAME: Joi.string().required(),
    DB_USER: Joi.string().required(),
    DB_PASSWORD: Joi.string().required(),
    // The system login (cbp_system, D51): the only service login whose RLS Bypass counts. Used by
    // withSystemContext for pre-tenant lookups, platform routes and jobs. Required in production;
    // elsewhere, without it, system transactions use DB_USER (fine for a db_owner dev login).
    DB_SYSTEM_USER: Joi.string().when('NODE_ENV', { is: 'production', then: Joi.required() }),
    DB_SYSTEM_PASSWORD: Joi.string().when('DB_SYSTEM_USER', { is: Joi.exist(), then: Joi.required() }),
    DB_POOL_MAX: Joi.number().integer().min(1).max(200).default(20),
    DB_POOL_MIN: Joi.number().integer().min(0).max(50).default(0),
    DB_POOL_ACQUIRE_MS: Joi.number().integer().min(1000).max(120000).default(30000),
    DB_POOL_IDLE_MS: Joi.number().integer().min(1000).max(600000).default(10000),
    DB_ENCRYPT: Joi.boolean().default(true),
    DB_TRUST_SERVER_CERTIFICATE: Joi.boolean().default(false),
  },
  jwtVerify: {
    JWT_PUBLIC_KEY_PATH: Joi.string().required(),
    JWT_ISSUER: Joi.string().max(100).default('cbp'),
    ACCESS_TOKEN_TTL: duration().default('15m'),
  },
  jwtSign: {
    JWT_PRIVATE_KEY_PATH: Joi.string().required(),
    REFRESH_TOKEN_TTL: duration().default('30d'),
    // 12 everywhere except tests, which may lower it for speed.
    BCRYPT_COST: Joi.number()
      .integer()
      .max(15)
      .default(12)
      .when('NODE_ENV', { is: 'test', then: Joi.number().min(4), otherwise: Joi.number().min(12) }),
    ADMIN_APP_URL: Joi.string()
      .uri({ scheme: ['http', 'https'] })
      .default('http://localhost:5174'),
  },
  upload: {
    UPLOAD_ROOT: absolutePath().required(),
    UPLOAD_PUBLIC_BASE: Joi.string().default('/uploads'),
    MAX_UPLOAD_MB: Joi.number().integer().min(1).max(50).default(5),
  },
  credentials: {
    CREDENTIALS_ENCRYPTION_KEY: Joi.string().hex().length(64).concat(isProd(Joi.string().required())),
  },
  smtp: {
    SMTP_HOST: Joi.string().allow(''),
    SMTP_PORT: Joi.number().integer().min(1).max(65535),
    SMTP_USER: Joi.string().allow(''),
    SMTP_PASSWORD: Joi.string().allow(''),
    SMTP_FROM: Joi.string().allow(''),
  },
  booking: {
    HOLD_TTL_SECONDS: Joi.number().integer().min(60).max(3600).default(480),
  },
};

/**
 * Validate `source` against the union of the given schema parts.
 * @param {Array<object>} schemaParts e.g. [parts.base, parts.db]
 * @param {object} [source] defaults to process.env
 * @returns {Readonly<object>}
 */
function loadEnv(schemaParts, source = process.env) {
  const keys = Object.assign({}, ...schemaParts);
  const schema = Joi.object(keys).unknown(true);
  const { value, error } = schema.validate(source, { abortEarly: false, convert: true });
  if (error) {
    const lines = error.details.map((d) => ` - ${d.message}`);
    const err = new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
    err.code = 'INVALID_ENV';
    throw err;
  }
  const picked = {};
  for (const k of Object.keys(keys)) if (value[k] !== undefined) picked[k] = value[k];
  for (const k of ['ACCESS_TOKEN_TTL', 'REFRESH_TOKEN_TTL']) {
    if (picked[k]) picked[`${k}_SECONDS`] = durationToSeconds(picked[k]);
  }
  picked.CORS_ALLOWED_ORIGINS_LIST = (picked.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return Object.freeze(picked);
}

module.exports = { parts, loadEnv, durationToSeconds };
