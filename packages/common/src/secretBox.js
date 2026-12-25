'use strict';
// AES-256-GCM sealing for secrets stored in the database, e.g. payment gateway credentials.
// Sealed text is `gcm2:<key id>:` + base64(iv 12 | tag 16 | ciphertext).
// - The key id comes from the key itself, so CREDENTIALS_ENCRYPTION_KEY can be changed: the new key
//   seals, the keys in CREDENTIALS_ENCRYPTION_OLD_KEYS still open what they sealed.
// - The place a secret belongs to (table, company, column, row) is bound in: a value copied
//   anywhere else doesn't open.
// - Nothing passes through unsealed: no key, or text that isn't sealed, throws.
const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');

const SEALED = /^gcm2:([0-9a-f]{8}):([A-Za-z0-9+/]+={0,2})$/;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function readKey(hex) {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('an encryption key must be 64 hex characters (32 bytes)');
  const key = Buffer.from(hex, 'hex');
  return { id: createHash('sha256').update(key).digest('hex').slice(0, 8), key };
}

/** The place as bytes for GCM. A half-named place throws, instead of protecting less than the caller thinks. */
function placeBytes({ table, tenantId, column, ...rest }) {
  if (![table, column].every((s) => typeof s === 'string' && s))
    throw new Error('a sealed value needs its table and column');
  if (!Number.isSafeInteger(tenantId) || tenantId <= 0) throw new Error('a sealed value needs its tenantId');
  const { rowId, ...unknown } = rest;
  if (Object.keys(unknown).length) throw new Error(`unknown place field: ${Object.keys(unknown).join(', ')}`);
  if ('rowId' in rest && (rowId === undefined || rowId === null || rowId === ''))
    throw new Error('rowId is empty: leave it out, or seal once the row has its id');
  // String(): a BIGINT id is text when it is read back.
  return Buffer.from(JSON.stringify([table, tenantId, column, ...('rowId' in rest ? [String(rowId)] : [])]));
}

/**
 * @typedef {{ table: string, tenantId: number, column: string, rowId?: number|string }} Place
 *   the same when opening as when sealing
 * @param {{ CREDENTIALS_ENCRYPTION_KEY?: string, CREDENTIALS_ENCRYPTION_OLD_KEYS_LIST?: string[] }} env
 *   validated config (parts.credentials)
 * @returns {{ seal: (text: string, place: Place) => string, open: (sealed: string, place: Place) => string }}
 */
function createSecretBox({
  CREDENTIALS_ENCRYPTION_KEY: current,
  CREDENTIALS_ENCRYPTION_OLD_KEYS_LIST: old = [],
}) {
  const sealing = current ? readKey(current) : null;
  const keys = new Map([...old.map(readKey), ...(sealing ? [sealing] : [])].map((k) => [k.id, k.key]));
  const assertKey = () => {
    if (!sealing)
      throw new Error('CREDENTIALS_ENCRYPTION_KEY is not set: secrets can be neither stored nor read');
  };

  return {
    seal(text, place) {
      assertKey();
      if (typeof text !== 'string') throw new Error('only text can be sealed');
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', sealing.key, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(placeBytes(place));
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return `gcm2:${sealing.id}:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`;
    },
    open(sealed, place) {
      assertKey();
      const m = typeof sealed === 'string' && SEALED.exec(sealed);
      if (!m) throw new Error('the value is not sealed');
      const key = keys.get(m[1]);
      if (!key)
        throw new Error(
          `the value was sealed with key ${m[1]}: add that key to CREDENTIALS_ENCRYPTION_OLD_KEYS`,
        );
      const raw = Buffer.from(m[2], 'base64');
      // The tag length is fixed (16 bytes): a truncated tag must never be accepted as a shorter one.
      if (raw.length < IV_BYTES + TAG_BYTES) throw new Error('the sealed value is truncated');
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(placeBytes(place));
      decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      const body = raw.subarray(IV_BYTES + TAG_BYTES);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    },
  };
}

module.exports = { createSecretBox };
