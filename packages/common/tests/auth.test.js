'use strict';
const { generateKeyPairSync } = require('node:crypto');
const jwt = require('jsonwebtoken');
const {
  passwordProblems,
  hashPassword,
  verifyPassword,
  dummyHash,
  hashCost,
  INVITED_SENTINEL,
  MAX_BYTES,
} = require('../src/auth/passwords');
const { configureHashPool, poolStats } = require('../src/auth/hashPool');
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
    expect(await verifyPassword('correct horse battery', await dummyHash(4))).toBe(false);
  });

  test('A42: hashing runs on worker threads, so the event loop keeps turning meanwhile', async () => {
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 5);
    try {
      await Promise.all([hashPassword('a long passphrase here', 10), hashPassword('another one here', 10)]);
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(2); // a main-thread bcrypt at cost 10 would block every tick
    expect(poolStats().workers).toBeGreaterThan(0);
  });

  test('A42: past the queue bound a hash is refused with 503 SERVICE_BUSY', async () => {
    configureHashPool({ maxQueue: 1 });
    try {
      const jobs = [1, 2, 3, 4, 5, 6].map((i) => hashPassword(`passphrase number ${i}`, 4));
      const results = await Promise.allSettled(jobs);
      const busy = results.filter((r) => r.status === 'rejected');
      expect(busy.length).toBeGreaterThan(0);
      expect(busy[0].reason).toMatchObject({ status: 503, code: 'SERVICE_BUSY' });
    } finally {
      configureHashPool({ maxQueue: 64 });
    }
  });

  test('A42: the invite sentinel never verifies; A2.10: a stored hash reports its cost', async () => {
    expect(await verifyPassword('anything at all here', INVITED_SENTINEL, 4)).toBe(false);
    expect(hashCost(await hashPassword('correct horse battery', 5))).toBe(5);
    expect(hashCost(INVITED_SENTINEL)).toBeNull();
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
    const { token, expiresIn } = svc.signAccess({
      userId: 5,
      tenantId: 10,
      typ: 'staff',
      aud: 'staff',
      tokenVersion: 0,
    });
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

  test('A6/A17: a token without an integer version, iat or exp is rejected; signing needs a version', () => {
    const sign = (claims, opts = {}) =>
      jwt.sign({ typ: 'staff', tid: 10, ...claims }, privateKey, {
        algorithm: 'RS256',
        subject: '5',
        audience: 'staff',
        issuer: 'cbp',
        ...opts,
      });
    expect(svc.verifyAccess(sign({ ver: 4 }, { expiresIn: 60 }), 'staff').tokenVersion).toBe(4);
    expect(() => svc.verifyAccess(sign({}, { expiresIn: 60 }), 'staff')).toThrow(); // pre-A6 token
    expect(() => svc.verifyAccess(sign({ ver: '4' }, { expiresIn: 60 }), 'staff')).toThrow();
    expect(() => svc.verifyAccess(sign({ ver: 4 }), 'staff')).toThrow(); // no exp
    const now = Math.floor(Date.now() / 1000);
    expect(() => svc.verifyAccess(sign({ ver: 4, iat: now + 0.5, exp: now + 60 }), 'staff')).toThrow();
    expect(() => svc.signAccess({ userId: 5, tenantId: 10, typ: 'staff', aud: 'staff' })).toThrow(
      /tokenVersion/,
    );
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
        foreign.signAccess({ userId: 5, tenantId: 10, typ: 'staff', aud: 'staff', tokenVersion: 0 }).token,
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
