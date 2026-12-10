'use strict';
const { seal, open, isSealed } = require('../src/secretBox');

const KEY = 'ab'.repeat(32);

describe('secretBox (A10)', () => {
  test('round trip; the sealed text holds nothing of the plain text', () => {
    const plain = JSON.stringify({ resetUrl: 'https://a.test/reset-password?token=' + 'cd'.repeat(32) });
    const sealed = seal(plain, KEY);
    expect(isSealed(sealed)).toBe(true);
    expect(sealed).not.toContain('token');
    expect(seal(plain, KEY)).not.toBe(sealed); // fresh IV each time
    expect(open(sealed, KEY)).toBe(plain);
  });

  test('tampering or the wrong key fails; no key leaves text plain and refuses sealed text', () => {
    const sealed = seal('secret', KEY);
    const flipped = sealed.slice(0, -2) + (sealed.at(-2) === 'A' ? 'B' : 'A') + sealed.at(-1);
    expect(() => open(flipped, KEY)).toThrow();
    expect(() => open(sealed, 'cd'.repeat(32))).toThrow();
    expect(seal('plain', undefined)).toBe('plain');
    expect(open('plain', KEY)).toBe('plain');
    expect(() => open(sealed, undefined)).toThrow(/no encryption key/);
    expect(() => seal('x', 'abcd')).toThrow(/32 bytes/);
  });

  test('a truncated value (short tag) is refused, never verified against a shorter tag', () => {
    const raw = Buffer.from(seal('', KEY).slice('gcm1:'.length), 'base64'); // iv + 16-byte tag
    expect(raw.length).toBe(28);
    const short = 'gcm1:' + raw.subarray(0, 12 + 4).toString('base64');
    expect(() => open(short, KEY)).toThrow(/truncated/);
  });
});
