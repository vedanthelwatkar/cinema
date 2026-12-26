'use strict';
// Joi-validated configuration. Each service composes the parts it needs and calls
// loadEnv() once at boot; a bad or missing variable fails the boot with a clear list.
const fs = require('node:fs');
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
/** A duration between min and max seconds (A2.8: a 0s or 30-day access token is a config bug). */
const boundedDuration = (min, max) =>
  duration().custom((v, h) => {
    const s = durationToSeconds(v);
    return s >= min && s <= max ? v : h.message(`{{#label}} must be between ${min}s and ${max}s`);
  });
const absolutePath = () =>
  Joi.string().custom((v, h) => (path.isAbsolute(v) ? v : h.error('any.invalid')), 'absolute path');
/** The path with links followed; the part that doesn't exist yet stays as written. */
function realPath(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const up = path.dirname(abs);
    return up === abs ? abs : path.join(realPath(up), path.basename(abs));
  }
}
/** `child` is `parent` or lies inside it (path.relative ignores case on Windows). */
const isInside = (parent, child) => {
  const rel = path.relative(realPath(parent), realPath(child));
  return rel === '' || !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
};
const procedureName = () =>
  Joi.string()
    .allow('')
    .pattern(/^dbo\.[A-Za-z_][A-Za-z0-9_]{0,127}$/, 'dbo.ProcedureName');
const isProd = (field) => Joi.when('NODE_ENV', { is: 'production', then: field });
// A timeout may use at most a third of the idempotency abandon threshold, so a request that is
// merely slow is never treated as abandoned (packages/common/src/idempotency.js, F1).
const underStale = () =>
  Joi.number()
    .integer()
    .min(1000)
    .max(Joi.ref('IDEMPOTENCY_STALE_SECONDS', { adjust: (s) => Math.floor((s * 1000) / 3) }));

/** A variable that was renamed: refuse it at boot so a stale config doesn't half-work. */
const renamed = (to) =>
  Joi.any()
    .forbidden()
    .messages({ 'any.unknown': `{#label} was renamed to ${to} (A2.3)` });

const isSet = Joi.string().min(1).required();
/** `address` or `Name <address>`. */
const mailAddress = () =>
  Joi.string()
    .allow('')
    .custom((v, h) => {
      const address = /^[^<>\r\n]*<([^<>\r\n]+)>$/.exec(v)?.[1] ?? v;
      return Joi.string().email({ tlds: false }).validate(address).error
        ? h.message('{#label} must be an email address, or a name followed by <address>')
        : v;
    });

const parts = {
  base: {
    // No default (A2.5): a production deploy that forgot it must not run with development rules
    // (no CORS or encryption-key checks, debug logging).
    NODE_ENV: Joi.string().valid('development', 'test', 'production').required(),
    PORT: Joi.number().integer().min(1).max(65535).required(),
    // The address to listen on: this machine only. In production the reverse proxy (IIS) runs on it and the
    // ports must not be reachable directly (set it if the proxy is on another machine); in development
    // nobody else on the office network may reach a developer's services (D106).
    HOST: Joi.string().ip({ cidr: 'forbidden' }).default('127.0.0.1'),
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
    // A5.2: requests handled at once per process; more get 503 + Retry-After before their body
    // is read. Size it to roughly 2-5 times DB_POOL_MAX (docs/architecture.md → Capacity).
    MAX_IN_FLIGHT_REQUESTS: Joi.number().integer().min(1).max(10000).default(200),
    // D87: of those, at most this many from one IP, so one client sending slow bodies can't take
    // every slot. Default: half of MAX_IN_FLIGHT_REQUESTS.
    MAX_IN_FLIGHT_PER_IP: Joi.number()
      .integer()
      .min(1)
      .max(Joi.ref('MAX_IN_FLIGHT_REQUESTS'))
      .default((env) => Math.max(1, Math.floor((env.MAX_IN_FLIGHT_REQUESTS || 200) / 2))),
    // A44/D87: the per-IP limit in front of every route. A flood guard only: a whole office shares
    // one NAT address (backoffice, booking and partner raise it in their src/config.js).
    RATE_LIMIT_PER_IP_PER_MIN: Joi.number().integer().min(10).max(100000).default(300),
    // D85: the API docs page (<base>/docs) is public when on, so production must opt in.
    API_DOCS_ENABLED: Joi.boolean().when('NODE_ENV', {
      is: 'production',
      then: Joi.boolean().default(false),
      otherwise: Joi.boolean().default(true),
    }),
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
    // A48/A5.8: the defaults suit backoffice/inventory/reporting; booking and partner raise them
    // through loadEnv's per-service defaults (their src/config.js). Sizing: docs/architecture.md.
    DB_POOL_MAX: Joi.number().integer().min(1).max(200).default(15),
    // Warm connections, so a burst after a quiet minute doesn't pay for many TLS logins at once.
    DB_POOL_MIN: Joi.number().integer().min(0).max(50).default(2),
    // A5.2: waiting longer for a connection only queues overload; 503 + Retry-After instead.
    DB_POOL_ACQUIRE_MS: Joi.number().integer().min(500).max(30000).default(5000),
    DB_POOL_IDLE_MS: Joi.number().integer().min(1000).max(600000).default(60000),
    DB_CONNECT_TIMEOUT_MS: Joi.number().integer().min(1000).max(60000).default(10000),
    DB_ENCRYPT: Joi.boolean().default(true),
    DB_TRUST_SERVER_CERTIFICATE: Joi.boolean().default(false),
  },
  // A2.3: one key pair per audience. Every service verifies staff tokens; only backoffice holds
  // the staff private key; only booking holds the customer pair. *_PREVIOUS_PUBLIC_KEY_PATH keeps
  // tokens signed by the old key valid during a rotation (remove it after ACCESS_TOKEN_TTL).
  jwtVerify: {
    JWT_STAFF_PUBLIC_KEY_PATH: Joi.string().required(),
    JWT_STAFF_PREVIOUS_PUBLIC_KEY_PATH: Joi.string(),
    JWT_PUBLIC_KEY_PATH: renamed('JWT_STAFF_PUBLIC_KEY_PATH'),
    JWT_ISSUER: Joi.string().max(100).default('cbp'),
    ACCESS_TOKEN_TTL: boundedDuration(60, 3600).default('15m'),
  },
  staffSigning: {
    JWT_STAFF_PRIVATE_KEY_PATH: Joi.string().required(),
    JWT_PRIVATE_KEY_PATH: renamed('JWT_STAFF_PRIVATE_KEY_PATH or JWT_CUSTOMER_PRIVATE_KEY_PATH'),
  },
  customerKeys: {
    JWT_CUSTOMER_PRIVATE_KEY_PATH: Joi.string().required(),
    JWT_CUSTOMER_PUBLIC_KEY_PATH: Joi.string().required(),
    JWT_CUSTOMER_PREVIOUS_PUBLIC_KEY_PATH: Joi.string(),
    JWT_PRIVATE_KEY_PATH: renamed('JWT_STAFF_PRIVATE_KEY_PATH or JWT_CUSTOMER_PRIVATE_KEY_PATH'),
  },
  // Buying without an account (D113).
  guestSessions: {
    GUEST_SESSIONS_PER_IP_PER_HOUR: Joi.number().integer().min(10).max(100000).default(300),
  },
  // Services that log people in: refresh sessions, password hashing.
  sessions: {
    REFRESH_TOKEN_TTL: boundedDuration(3600, 90 * 86400).default('30d'),
    // A refresh family (one login) ends this long after the login, however often it rotates.
    REFRESH_FAMILY_MAX_AGE: boundedDuration(86400, 365 * 86400).default('90d'),
    // 12 everywhere except tests, which may lower it for speed.
    BCRYPT_COST: Joi.number()
      .integer()
      .max(15)
      .default(12)
      .when('NODE_ENV', { is: 'test', then: Joi.number().min(4), otherwise: Joi.number().min(12) }),
    // bcrypt runs on this many worker threads (A42); more queued than BCRYPT_MAX_QUEUE → 503.
    BCRYPT_THREADS: Joi.number().integer().min(1).max(16).default(2),
    BCRYPT_MAX_QUEUE: Joi.number().integer().min(1).max(1000).default(64),
    // D87: per IP and 15 minutes. Only refused logins count, so a shift signing in from one address
    // is never locked out; guessing one account is stopped earlier (loginThrottle, account lock).
    LOGIN_FAILURES_PER_IP_PER_15MIN: Joi.number().integer().min(5).max(10000).default(100),
    SESSION_REQUESTS_PER_IP_PER_15MIN: Joi.number().integer().min(30).max(100000).default(3000),
    // D87: a refresh token presented again this soon after its rotation is a lost response or a
    // second tab, not theft. 0 turns it off.
    REFRESH_REUSE_GRACE_SECONDS: Joi.number().integer().min(0).max(60).default(30),
  },
  upload: {
    UPLOAD_ROOT: absolutePath().required(), // public images, served by the proxy
    UPLOAD_PUBLIC_BASE: Joi.string().default('/uploads'),
    MAX_UPLOAD_MB: Joi.number().integer().min(1).max(50).default(5),
  },
  // Services that store private PDFs (N8): their own folder, checked in loadEnv.
  privateUpload: {
    UPLOAD_PRIVATE_ROOT: absolutePath().required(),
  },
  credentials: {
    CREDENTIALS_ENCRYPTION_KEY: Joi.string().hex().length(64).concat(isProd(Joi.string().required())),
    // Only after the key was changed: the earlier keys, comma-separated. They still open what they
    // sealed (secretBox.js). The message is our own: Joi's would print the keys.
    CREDENTIALS_ENCRYPTION_OLD_KEYS: Joi.string()
      .allow('')
      .pattern(/^\s*[0-9a-f]{64}\s*(,\s*[0-9a-f]{64}\s*)*$/i)
      .messages({ 'string.pattern.base': '{#label} must be keys of 64 hex characters, separated by commas' }),
  },
  // Which of the gateway's two worlds this installation uses. An account belongs to the one it was made in, so test
  // keys can't take real bookings, and real ones aren't used by a test server.
  gateway: {
    PAYMENT_ENVIRONMENT: Joi.string()
      .valid('SANDBOX', 'PRODUCTION')
      .when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.any().default('SANDBOX') }),
  },
  // While somebody pays (docs/payments.md → Starting a payment, D130): how long the hold lives from then on, and how much
  // earlier the gateway's order ends. The booking service checks at boot that they fit the gateway.
  payments: {
    PAYMENT_WINDOW_SECONDS: Joi.number().integer().min(300).max(7200).default(1680),
    PAYMENT_SETTLE_SECONDS: Joi.number().integer().min(60).max(3600).default(600),
  },
  // The mail server (D143). Without SMTP_HOST emails are queued and none is sent; with it, what a server can't do
  // without is asked for at boot instead of failing on every email.
  smtp: {
    SMTP_HOST: Joi.string().allow(''),
    SMTP_PORT: Joi.number().integer().min(1).max(65535).empty('').default(587),
    SMTP_USER: Joi.string().allow(''),
    SMTP_PASSWORD: Joi.string()
      .allow('')
      .when('SMTP_USER', { is: isSet, then: Joi.string().min(1).disallow('').required() }),
    // Every email goes to this address instead: required where real customers must not be written to, that is
    // everywhere but where real money is taken. A copy of the real database may be on a test server.
    SMTP_REDIRECT_TO: mailAddress().when('SMTP_HOST', {
      is: isSet,
      then: Joi.when('PAYMENT_ENVIRONMENT', {
        is: 'PRODUCTION',
        then: Joi.valid('').messages({ 'any.only': '{#label} is for test servers only' }),
        otherwise: Joi.string().disallow('').required(),
      }),
    }),
    SMTP_FROM: mailAddress().when('SMTP_HOST', { is: isSet, then: Joi.string().disallow('').required() }),
  },
  // The folder the back office keeps public images in, for the logo in an email; needs parts.smtp.
  logos: {
    UPLOAD_ROOT: absolutePath()
      .allow('')
      .when('SMTP_HOST', { is: isSet, then: Joi.string().disallow('').required() }),
  },
  // The client's stored procedures (D74, D86). Unset or empty = not connected. `dbo` only: the
  // service logins may execute nothing in other schemas (create-logins.sql).
  clientProcedures: {
    TAX_PROCEDURE: procedureName(),
    REBATE_PROCEDURE: procedureName(),
  },
};

/**
 * Validate `source` against the union of the given schema parts.
 * @param {Array<object>} schemaParts e.g. [parts.base, parts.db]
 * @param {object} [source] defaults to process.env
 * @param {{ defaults?: Record<string, string|number> }} [opts] per-service defaults
 * @returns {Readonly<object>}
 */
function loadEnv(schemaParts, source = process.env, { defaults = {} } = {}) {
  const keys = Object.assign({}, ...schemaParts);
  // Per-service defaults (e.g. booking's larger pool); anything set in the environment wins.
  source = { ...defaults, ...source };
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
  for (const k of ['ACCESS_TOKEN_TTL', 'REFRESH_TOKEN_TTL', 'REFRESH_FAMILY_MAX_AGE']) {
    if (picked[k]) picked[`${k}_SECONDS`] = durationToSeconds(picked[k]);
  }
  if (picked.REFRESH_FAMILY_MAX_AGE_SECONDS < picked.REFRESH_TOKEN_TTL_SECONDS) {
    const err = new Error(
      'Invalid environment configuration:\n - "REFRESH_FAMILY_MAX_AGE" must be at least REFRESH_TOKEN_TTL',
    );
    err.code = 'INVALID_ENV';
    throw err;
  }
  // N8: whatever the proxy serves, it can't reach a private file by serving the public folder.
  if (picked.UPLOAD_ROOT && picked.UPLOAD_PRIVATE_ROOT) {
    const { UPLOAD_ROOT: pub, UPLOAD_PRIVATE_ROOT: priv } = picked;
    if (isInside(pub, priv) || isInside(priv, pub)) {
      const err = new Error(
        'Invalid environment configuration:\n - "UPLOAD_PRIVATE_ROOT" and "UPLOAD_ROOT" must be separate folders, neither inside the other',
      );
      err.code = 'INVALID_ENV';
      throw err;
    }
  }
  // A45: a request that waits for a pool connection twice (claim + business transaction), runs a
  // statement and calls out must still finish well before its idempotency key counts as
  // abandoned; otherwise a retry could reclaim the key while the first attempt is still working.
  if (picked.DB_POOL_ACQUIRE_MS && picked.IDEMPOTENCY_STALE_SECONDS) {
    const worst =
      2 * picked.DB_POOL_ACQUIRE_MS + (picked.DB_REQUEST_TIMEOUT_MS || 0) + (picked.OUTBOUND_TIMEOUT_MS || 0);
    if (worst >= picked.IDEMPOTENCY_STALE_SECONDS * 1000) {
      const err = new Error(
        'Invalid environment configuration:\n - 2 × DB_POOL_ACQUIRE_MS + DB_REQUEST_TIMEOUT_MS + OUTBOUND_TIMEOUT_MS must be below IDEMPOTENCY_STALE_SECONDS',
      );
      err.code = 'INVALID_ENV';
      throw err;
    }
  }
  for (const k of ['CORS_ALLOWED_ORIGINS', 'CREDENTIALS_ENCRYPTION_OLD_KEYS']) {
    picked[`${k}_LIST`] = (picked[k] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return Object.freeze(picked);
}

/**
 * Load a development .env file into process.env, never in production (A14): there every
 * variable comes from the real environment, and a stray file must not fill the gaps.
 * @param {string} file absolute path
 * @returns {boolean} whether the file was read
 */
function loadDotEnv(file) {
  if (process.env.NODE_ENV === 'production' || !fs.existsSync(file)) return false;
  process.loadEnvFile(file);
  return true;
}

module.exports = { parts, loadEnv, loadDotEnv, durationToSeconds };
