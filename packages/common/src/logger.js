'use strict';
// winston JSON logger with deep redaction of sensitive keys.
const winston = require('winston');

const SENSITIVE =
  /(password|passcode|passphrase|token|authorization|bearer|cookie|secret|encrypted$|private[-_]?key|encryption[-_]?key|api[-_]?key|signature|hmac|jwt|credential|cvv|card[-_]?number|(reset|invite)[-_]?(url|link)|^link$)/i;
// Case-sensitive word starts, so "pincode"/"PinCode", "footprint" and "spin" stay readable while
// pin, cardPin, CARD_PIN, otp, otpCode and customerOtp are redacted.
const SENSITIVE_WORDS = /(^|_)(pin|PIN|otp|OTP)$|[a-z]Pin$|(^|_)(otp|OTP)|[a-z]Otp/;
const isSensitive = (k) => SENSITIVE.test(k) || SENSITIVE_WORDS.test(k);
const REDACTED = '[REDACTED]';

// D122: customers' contact details are never written down. Keys that name a customer are hidden
// everywhere, AuditLog included.
const CUSTOMER =
  /(customer|buyer|guest|payer)[-_ ]?(first|last|full)?[-_ ]?(name|mobile|phone|e[-_ ]?mail|contact|vpa|upi)/i;
const CUSTOMER_OBJECT = /^(customer|buyer|guest|payer)([-_ ]?(details|info|data))?$/i;
// Keys that don't say whose they are: hidden in log lines and inside a customer object, kept in
// AuditLog, which must show how a cinema's phone or a staff member's mobile was changed.
const CONTACT =
  /(mobile|phone|msisdn|vpa)([-_ ]?(number|no))?$|^contact$|^upi$|upi[-_ ]?(id|vpa|address|handle)$/i;
// An email given to the log line itself is meant (a staff account); one inside an object came along with it.
const EMAIL = /e[-_ ]?mail([-_ ]?(address|id))?$/i;
const PERSON_NAME = /^((first|last|full)[-_ ]?)?name$/i;
/** @param {{ contacts: boolean, nested?: boolean, customer?: boolean }} where */
const isHidden = (k, { contacts, nested, customer }) =>
  isSensitive(k) ||
  CUSTOMER.test(k) ||
  ((contacts || customer) && CONTACT.test(k)) ||
  (((contacts && nested) || customer) && EMAIL.test(k)) ||
  (Boolean(customer) && PERSON_NAME.test(k));
/** Where the values inside `key` are. */
const inside = (k, where) => ({
  contacts: where.contacts,
  nested: true,
  customer: where.customer || CUSTOMER_OBJECT.test(k),
});

// A13: secrets also hide inside text: SQL Server's truncation error quotes the value it cut
// (a reset link in an EmailOutbox insert), a stack can carry a header, a message a URL.
const TEXT_SECRETS = [
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`],
  [/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, REDACTED],
  [/([?&](?:token|key|code|sig|signature)=)[^&\s'"]+/gi, `$1${REDACTED}`],
  [/(Truncated value: ')(?:[^']|'')*'/g, `$1${REDACTED}'`],
  [/\b[0-9a-fA-F]{64,}\b/g, REDACTED],
];
// A56: one test decides whether any pattern can match, so ordinary strings (ids, routes,
// methods) skip the five replaces.
const MAYBE_SECRET = /bearer|eyJ|[?&](?:token|key|code|sig)|Truncated value|[0-9a-fA-F]{64}/i;
/** @param {string} text */
function scrub(text) {
  if (!MAYBE_SECRET.test(text)) return text;
  let out = text;
  for (const [re, by] of TEXT_SECRETS) out = out.replace(re, by);
  return out;
}
const MAX_DEPTH = 8;

/** SQL Server's error number, however Sequelize wrapped the error. Never its text or values. */
function sqlErrorNumber(err) {
  for (let e = err, depth = 0; e && depth < 5; e = e.parent || e.original || e.cause, depth += 1) {
    if (Number.isInteger(e.number)) return e.number;
  }
  return undefined;
}

/** For AuditLog: hides secrets and customers' details. Log lines hide more (redactFormat). */
const redact = (value) => clean(value, { contacts: false });

function clean(value, where, depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') return scrub(value);
  if (value === null || typeof value !== 'object') return value;
  // Audit before/after JSON keeps dates and RowVersions (not '{}' or byte-index objects).
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Buffer.isBuffer(value))
    return value.length <= 64 ? value.toString('base64') : `[BUFFER ${value.length} bytes]`;
  if (depth > MAX_DEPTH) return '[TRUNCATED]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (value instanceof Error) {
      return {
        name: value.name,
        message: typeof value.message === 'string' ? scrub(value.message) : value.message,
        code: value.code,
        sqlNumber: sqlErrorNumber(value),
        stack: typeof value.stack === 'string' ? scrub(value.stack) : value.stack,
      };
    }
    if (Array.isArray(value)) return value.map((v) => clean(v, where, depth + 1, seen));
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isHidden(k, where) ? REDACTED : clean(v, inside(k, where), depth + 1, seen);
    }
    return out;
  } finally {
    // Only ancestors count as cycles: the same object reached twice side by side is kept.
    seen.delete(value);
  }
}

const LOG_LINE = { contacts: true };
const redactFormat = winston.format((info) => {
  if (typeof info.message === 'string') info.message = scrub(info.message);
  for (const key of Object.keys(info)) {
    if (key === 'level' || key === 'message') continue;
    const v = info[key];
    if (isHidden(key, LOG_LINE)) info[key] = REDACTED;
    else if (v !== null && (typeof v === 'object' || typeof v === 'string'))
      info[key] = clean(v, inside(key, LOG_LINE));
    // A56: numbers, booleans, null and undefined pass through untouched.
  }
  return info;
});

function createLogger({ level = 'info', service, silent = false, transports } = {}) {
  // A56: winston runs the format chain even for a level the logger will drop; this gate drops
  // the line first, so a debug log on a hot path costs nothing in production.
  let self;
  const levelGate = winston.format((info) =>
    self.silent || !self.isLevelEnabled(info.level) ? false : info,
  );
  self = winston.createLogger({
    level,
    silent,
    defaultMeta: service ? { service } : undefined,
    format: winston.format.combine(
      levelGate(),
      redactFormat(),
      winston.format.timestamp(),
      winston.format.json(),
    ),
    transports: transports || [new winston.transports.Console()],
  });
  return self;
}

// Silent under tests unless TEST_LOG=1 (e.g. `TEST_LOG=1 LOG_LEVEL=debug npm run test:integration`
// to see the error behind a 500). Read from process.env directly: tests build env objects by hand.
const quietInTests = (nodeEnv) => nodeEnv === 'test' && process.env.TEST_LOG !== '1';

// Shared instance. Services call configureLogger(env, service) at boot.
const logger = createLogger({
  level: process.env.TEST_LOG === '1' ? process.env.LOG_LEVEL || 'debug' : 'info',
  silent: quietInTests(process.env.NODE_ENV),
});

function configureLogger({ LOG_LEVEL, NODE_ENV }, service) {
  logger.level = LOG_LEVEL || (process.env.TEST_LOG === '1' ? 'debug' : 'info');
  logger.silent = quietInTests(NODE_ENV);
  if (service) logger.defaultMeta = { service };
  return logger;
}

module.exports = { logger, createLogger, configureLogger, redact, scrub, SENSITIVE };
