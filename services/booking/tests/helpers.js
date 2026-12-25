'use strict';
const { generateKeyPairSync } = require('node:crypto');
const { loadEnv, parts } = require('@cbp/common/env');
const { createTokenService } = require('@cbp/common/auth/tokens');

const pair = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
const tokens = createTokenService({ audiences: { customer: pair() }, issuer: 'cbp', accessTtlSeconds: 900 });

const env = loadEnv([parts.base, parts.guestSessions, parts.credentials, parts.gateway, parts.payments], {
  NODE_ENV: 'test',
  PORT: '1',
  CORS_ALLOWED_ORIGINS: 'http://web.test',
  CREDENTIALS_ENCRYPTION_KEY: 'ab'.repeat(32),
});

module.exports = { env, tokens };
