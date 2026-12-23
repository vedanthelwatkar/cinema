'use strict';
// AES-256-GCM sealing for secrets stored in the database (CREDENTIALS_ENCRYPTION_KEY, 32 bytes
// hex): email links in EmailOutbox.PayloadJson (A10; none today, D95), gateway credentials
// later. Sealed text is `gcm1:` + base64(iv 12 | tag 16 | ciphertext); anything without the
// prefix is plain (development without a key, rows from before sealing).
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');

const PREFIX = 'gcm1:';

const keyOf = (keyHex) => {
  const key = Buffer.from(String(keyHex), 'hex');
  if (key.length !== 32) throw new Error('encryption key must be 32 bytes (64 hex characters)');
  return key;
};

const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * @param {string} text
 * @param {string|undefined} keyHex no key (development, tests) → the text unchanged; production
 *   always has one (env validation).
 */
function seal(text, keyHex) {
  if (!keyHex) return text;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyOf(keyHex), iv, { authTagLength: TAG_BYTES });
  const body = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

/** Inverse of seal. Plain text passes through; a sealed value without its key throws. */
function open(text, keyHex) {
  if (typeof text !== 'string' || !text.startsWith(PREFIX)) return text;
  if (!keyHex) throw new Error('sealed value but no encryption key');
  const raw = Buffer.from(text.slice(PREFIX.length), 'base64');
  // The tag length is fixed (16 bytes): a truncated tag must never be accepted as a shorter one.
  if (raw.length < IV_BYTES + TAG_BYTES) throw new Error('sealed value is truncated');
  const decipher = createDecipheriv('aes-256-gcm', keyOf(keyHex), raw.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString(
    'utf8',
  );
}

const isSealed = (text) => typeof text === 'string' && text.startsWith(PREFIX);

module.exports = { seal, open, isSealed };
