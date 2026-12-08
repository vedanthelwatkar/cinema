'use strict';
// winston JSON logger with deep redaction of sensitive keys.
const winston = require('winston');

const SENSITIVE =
  /(password|passcode|passphrase|token|authorization|cookie|secret|encrypted$|private_?key|encryption_?key|api_?key|signature|hmac|^jwt|credential|cvv|card_?number)/i;
// Case-sensitive word starts, so "pincode"/"PinCode", "footprint" and "spin" stay readable while
// pin, cardPin, CARD_PIN, otp, otpCode and customerOtp are redacted.
const SENSITIVE_WORDS = /(^|_)(pin|PIN|otp|OTP)$|[a-z]Pin$|(^|_)(otp|OTP)|[a-z]Otp/;
const isSensitive = (k) => SENSITIVE.test(k) || SENSITIVE_WORDS.test(k);
const REDACTED = '[REDACTED]';
const MAX_DEPTH = 8;

function redact(value, depth = 0, seen = new WeakSet()) {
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
      return { name: value.name, message: value.message, code: value.code, stack: value.stack };
    }
    if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1, seen));
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitive(k) ? REDACTED : redact(v, depth + 1, seen);
    }
    return out;
  } finally {
    // Only ancestors count as cycles: the same object reached twice side by side is kept.
    seen.delete(value);
  }
}

const redactFormat = winston.format((info) => {
  for (const key of Object.keys(info)) {
    if (key === 'level' || key === 'message') continue;
    info[key] = isSensitive(key) ? REDACTED : redact(info[key]);
  }
  return info;
});

function createLogger({ level = 'info', service, silent = false, transports } = {}) {
  return winston.createLogger({
    level,
    silent,
    defaultMeta: service ? { service } : undefined,
    format: winston.format.combine(redactFormat(), winston.format.timestamp(), winston.format.json()),
    transports: transports || [new winston.transports.Console()],
  });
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

module.exports = { logger, createLogger, configureLogger, redact, SENSITIVE };
