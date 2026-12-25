'use strict';
// The code on a ticket and what its QR says (docs/booking-engine.md → Booking reference and ticket).
const { createHmac, hkdfSync, randomBytes, randomInt, timingSafeEqual } = require('node:crypto');

// Crockford's base32: no I, L, O or U, so a code can be read out and typed in.
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 10;
const SIGNATURE_BYTES = 10;
const QR = new RegExp(`^([${LETTERS}]{${CODE_LENGTH}})\\.([0-9A-F]{${SIGNATURE_BYTES * 2}})$`);

const newBookingCode = () =>
  Array.from({ length: CODE_LENGTH }, () => LETTERS[randomInt(LETTERS.length)]).join('');

/**
 * The signature only tells a made-up code from one of ours; whether a ticket is still good is asked of the database.
 * Its key comes from the server's own, so nothing has to be stored; the company is part of what is signed. After a key
 * change the earlier keys still read the tickets they signed. Without a key (development) it is a new one at every start.
 * @param {{ CREDENTIALS_ENCRYPTION_KEY?: string, CREDENTIALS_ENCRYPTION_OLD_KEYS_LIST?: string[] }} env
 */
function createTickets({
  CREDENTIALS_ENCRYPTION_KEY: current,
  CREDENTIALS_ENCRYPTION_OLD_KEYS_LIST: old = [],
}) {
  const keys = [
    current ? Buffer.from(current, 'hex') : randomBytes(32),
    ...old.map((k) => Buffer.from(k, 'hex')),
  ].map((secret) => Buffer.from(hkdfSync('sha256', secret, '', 'ticket-qr', 32)));
  const sign = (key, tenantId, code) =>
    createHmac('sha256', key).update(`${tenantId}\n${code}`).digest().subarray(0, SIGNATURE_BYTES);

  return {
    /** The text of the QR code: capitals, digits and a dot, which keeps the picture small. */
    qrOf: (tenantId, code) => `${code}.${sign(keys[0], tenantId, code).toString('hex').toUpperCase()}`,
    /** The booking code of a scanned text, or null when this company never made it. */
    readQr(tenantId, text) {
      const [, code, signature] = QR.exec(text) ?? [];
      if (!code) return null;
      const given = Buffer.from(signature, 'hex');
      return keys.some((key) => timingSafeEqual(sign(key, tenantId, code), given)) ? code : null;
    },
  };
}

module.exports = { createTickets, newBookingCode };
