'use strict';
const { generateKeyPairSync } = require('node:crypto');
const jwt = require('jsonwebtoken');
const {
  passwordProblems,
  hashPassword,
  verifyPassword,
  dummyHash,
  MAX_BYTES,
} = require('../src/auth/passwords');
const { createTokenService, newOpaqueToken, sha256 } = require('../src/auth/tokens');

describe('password policy', () => {
  test.each([
    ['short', 'abc123'],
    ['common', 'password123'],
    ['too many bytes', 'é'.repeat(MAX_BYTES)],
    ['blank-looking', ' '.repeat(12)],
    ['short once trimmed', '   abcdefg   '],
    ['control characters', 'abcdefghij\u0007k'],
  ])('%s → rejected', (_n, pw) => expect(passwordProblems(pw).length).toBeGreaterThan(0));

  test('equal to the email → rejected; a long passphrase → ok', () => {
    expect(passwordProblems('boss@acme.test', { email: 'Boss@Acme.test' }).length).toBeGreaterThan(0);
    expect(passwordProblems('correct horse battery staple')).toEqual([]);
    // R14: padding doesn't get a common password past the list.
    expect(passwordProblems('  password123  ')).toContain('Password is too common.');
  });

  test('hash + verify round trip; dummy hash never verifies a real password', async () => {
    const h = await hashPassword('correct horse battery', 4);
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('wrong horse battery', h)).toBe(false);
    expect(await verifyPassword('correct horse battery', dummyHash(4))).toBe(false);
  });
});

describe('tokens', () => {
  const pair = () =>
    generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
  const { privateKey, publicKey } = pair();
  const svc = createTokenService({ privateKey, publicKey, issuer: 'cbp', accessTtlSeconds: 900 });

  test('RS256 round trip with claims; wrong audience rejected', () => {
    const { token, expiresIn } = svc.signAccess({ userId: 5, tenantId: 10, typ: 'staff', aud: 'staff' });
    expect(expiresIn).toBe(900);
    expect(jwt.decode(token, { complete: true }).header.alg).toBe('RS256');
    expect(svc.verifyAccess(token, 'staff')).toMatchObject({ userId: 5, tenantId: 10, typ: 'staff' });
    expect(() => svc.verifyAccess(token, 'customer')).toThrow();
  });

  test('R14: a tenant id claim of 0 or less is rejected', () => {
    for (const tid of [0, -3]) {
      const bad = jwt.sign({ typ: 'staff', tid }, privateKey, {
        algorithm: 'RS256',
        subject: '5',
        audience: 'staff',
        issuer: 'cbp',
      });
      expect(() => svc.verifyAccess(bad, 'staff')).toThrow();
    }
  });

  test('token signed by another key, HS256 with the public key as secret, or expired → rejected', () => {
    const other = pair();
    const foreign = createTokenService({
      privateKey: other.privateKey,
      publicKey: other.publicKey,
      issuer: 'cbp',
      accessTtlSeconds: 900,
    });
    expect(() =>
      svc.verifyAccess(
        foreign.signAccess({ userId: 5, tenantId: 10, typ: 'staff', aud: 'staff' }).token,
        'staff',
      ),
    ).toThrow();
    const hs = jwt.sign({ typ: 'staff', tid: 10 }, publicKey, {
      algorithm: 'HS256',
      subject: '5',
      audience: 'staff',
      issuer: 'cbp',
    });
    expect(() => svc.verifyAccess(hs, 'staff')).toThrow();
    const expired = jwt.sign({ typ: 'staff', tid: 10, exp: Math.floor(Date.now() / 1000) - 10 }, privateKey, {
      algorithm: 'RS256',
      subject: '5',
      audience: 'staff',
      issuer: 'cbp',
    });
    expect(() => svc.verifyAccess(expired, 'staff')).toThrow();
  });

  test('opaque tokens are 256-bit hex and hashed with sha256', () => {
    const t = newOpaqueToken();
    expect(t.raw).toMatch(/^[0-9a-f]{64}$/);
    expect(newOpaqueToken().raw).not.toBe(t.raw);
    expect(t.hash).toBe(sha256(t.raw));
    expect(t.hash).not.toBe(t.raw);
  });
});
