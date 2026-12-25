'use strict';
const { createHash } = require('node:crypto');
const { createSecretBox } = require('../src/secretBox');

const KEY = 'ab'.repeat(32);
const NEW_KEY = 'cd'.repeat(32);
const place = { table: 'PaymentGatewayConfig', tenantId: 7, column: 'SecretEncrypted' };
const boxOf = (key, old) =>
  createSecretBox({ CREDENTIALS_ENCRYPTION_KEY: key, CREDENTIALS_ENCRYPTION_OLD_KEYS_LIST: old });
const box = boxOf(KEY);

test('round trip; the sealed text names its key and holds nothing of the plain text', () => {
  const sealed = box.seal('gateway-secret ₹', place);
  const id = createHash('sha256').update(Buffer.from(KEY, 'hex')).digest('hex').slice(0, 8);
  expect(sealed.startsWith(`gcm2:${id}:`)).toBe(true);
  expect(sealed).not.toContain('gateway');
  expect(box.seal('gateway-secret ₹', place)).not.toBe(sealed); // fresh IV each time
  expect(box.open(sealed, place)).toBe('gateway-secret ₹');
});

test('a value copied to another table, company, column or row does not open', () => {
  const sealed = box.seal('s', { ...place, rowId: 5 });
  expect(box.open(sealed, { ...place, rowId: '5' })).toBe('s'); // a BIGINT id is read back as text
  for (const other of [
    { ...place, rowId: 6 },
    { ...place },
    { ...place, rowId: 5, tenantId: 8 },
    { ...place, rowId: 5, table: 'PartnerKey' },
    { ...place, rowId: 5, column: 'WebhookSecretEncrypted' },
  ])
    expect(() => box.open(sealed, other)).toThrow();
});

test('a half-named place is refused', () => {
  for (const [bad, message] of [
    [{ ...place, tenantId: undefined }, /tenantId/],
    [{ ...place, tenantId: '7' }, /tenantId/],
    [{ ...place, table: '' }, /table/],
    [{ ...place, column: undefined }, /column/],
    [{ ...place, rowId: undefined }, /rowId/],
    [{ ...place, row: 5 }, /unknown place field: row/],
  ])
    expect(() => box.seal('s', bad)).toThrow(message);
});

test('after a key change the new key seals and the old one still opens', () => {
  const before = box.seal('s', place);
  const both = boxOf(NEW_KEY, [KEY]);
  expect(both.open(before, place)).toBe('s');
  const after = both.seal('s', place);
  expect(boxOf(NEW_KEY).open(after, place)).toBe('s');
  expect(() => boxOf(NEW_KEY).open(before, place)).toThrow(/CREDENTIALS_ENCRYPTION_OLD_KEYS/);
});

test('without a key, or with text that is not sealed, it throws and passes nothing through', () => {
  const none = boxOf(undefined);
  expect(() => none.seal('s', place)).toThrow(/CREDENTIALS_ENCRYPTION_KEY is not set/);
  expect(() => none.open(box.seal('s', place), place)).toThrow(/CREDENTIALS_ENCRYPTION_KEY is not set/);
  for (const plain of ['plain', '', null, undefined, 'gcm1:AAAA', 'gcm2:zz:AAAA'])
    expect(() => box.open(plain, place)).toThrow(/not sealed/);
  expect(() => box.seal(undefined, place)).toThrow(/only text/);
});

test('a key must be exactly 64 hex characters', () => {
  for (const bad of ['abcd', 'ab'.repeat(31) + 'zz', KEY + 'zz', KEY + '\n'])
    expect(() => boxOf(bad)).toThrow(/64 hex/);
});

test('a changed or truncated value is refused', () => {
  const [prefix, id, data] = box.seal('secret', place).split(':');
  const raw = Buffer.from(data, 'base64');
  const withRaw = (b) => [prefix, id, b.toString('base64')].join(':');
  const flipped = Buffer.from(raw);
  flipped[flipped.length - 1] ^= 1;
  expect(() => box.open(withRaw(flipped), place)).toThrow();
  // A short tag must never be verified as a shorter one.
  expect(() => box.open(withRaw(raw.subarray(0, 12 + 4)), place)).toThrow(/truncated/);
});
