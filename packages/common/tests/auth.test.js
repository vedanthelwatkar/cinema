'use strict';
const { generateKeyPairSync, createPublicKey } = require('node:crypto');
const jwt = require('jsonwebtoken');
const {
  passwordProblems,
  hashPassword,
  verifyPassword,
  dummyHash,
  hashCost,
  MAX_BYTES,
} = require('../src/auth/passwords');
const { configureHashPool, poolStats } = require('../src/auth/hashPool');
const { createTokenService, readAudienceKeys, kidOf, newOpaqueToken, sha256 } = require('../src/auth/tokens');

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
    // bcrypt ignores bytes past 72: the real password plus anything must not match
    const full = 'k'.repeat(72);
    const long = await hashPassword(full, 4);
    expect(await verifyPassword(full, long)).toBe(true);
    expect(await verifyPassword(`${full}x`, long, 4)).toBe(false);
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
      expect(busy[0].reason).toMatchObject({
        status: 503,
        code: 'SERVICE_BUSY',
        details: { reason: 'HASH_QUEUE' },
        retryAfterSeconds: 1,
      });
    } finally {
      configureHashPool({ maxQueue: 64 });
    }
  });

  test('A42, D95: the marker old invited users hold never verifies, nor does null; A2.10: a stored hash reports its cost', async () => {
    expect(await verifyPassword('!INVITED', '!INVITED', 4)).toBe(false);
    expect(await verifyPassword('anything at all here', null, 4)).toBe(false);
    expect(hashCost(await hashPassword('correct horse battery', 5))).toBe(5);
    expect(hashCost('!INVITED')).toBeNull();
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
  const svc = createTokenService({
    audiences: { staff: { privateKey, publicKey } },
    issuer: 'cbp',
    accessTtlSeconds: 900,
  });
  const kid = kidOf('staff', createPublicKey(publicKey));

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
        keyid: kid,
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
        keyid: kid,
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
      audiences: { staff: { privateKey: other.privateKey, publicKey: other.publicKey } },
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

  test('A2.3: one key pair per audience; a token signed with the customer key never passes as staff', () => {
    const cust = pair();
    const both = createTokenService({
      audiences: {
        staff: { publicKey },
        customer: { privateKey: cust.privateKey, publicKey: cust.publicKey },
      },
      issuer: 'cbp',
      accessTtlSeconds: 900,
    });
    const c = both.signAccess({ userId: 5, tenantId: 10, typ: 'customer', aud: 'customer', tokenVersion: 0 });
    expect(jwt.decode(c.token, { complete: true }).header.kid).toMatch(/^customer-/);
    expect(both.verifyAccess(c.token, 'customer').userId).toBe(5);
    // A leaked customer key forging a staff token: right claims, wrong key set → 401.
    const forged = jwt.sign({ typ: 'staff', tid: null, ver: 0 }, cust.privateKey, {
      algorithm: 'RS256',
      keyid: kidOf('customer', createPublicKey(cust.publicKey)),
      subject: '1',
      audience: 'staff',
      issuer: 'cbp',
      expiresIn: 60,
    });
    expect(() => both.verifyAccess(forged, 'staff')).toThrow();
    // No staff private key here: this service can't mint staff tokens.
    expect(() =>
      both.signAccess({ userId: 1, tenantId: null, typ: 'staff', aud: 'staff', tokenVersion: 0 }),
    ).toThrow(/cannot mint staff/);
    // A token without a kid is refused.
    const bare = jwt.sign({ typ: 'staff', tid: 10, ver: 0 }, privateKey, {
      algorithm: 'RS256',
      subject: '5',
      audience: 'staff',
      issuer: 'cbp',
      expiresIn: 60,
    });
    expect(() => svc.verifyAccess(bare, 'staff')).toThrow();
  });

  test('D113: a guest token is only a guest token, and ends with its session', () => {
    const cust = pair();
    const booking = createTokenService({
      audiences: { customer: { privateKey: cust.privateKey, publicKey: cust.publicKey } },
      issuer: 'cbp',
      accessTtlSeconds: 900,
    });
    const sessionId = '0d9f2c1e-6a55-4c0b-9a3e-1f2d3c4b5a69';
    const mint = (o = {}) =>
      booking.signGuest({ sessionId, tenantId: 10, expiresAt: new Date(Date.now() + 60000), ...o });
    expect(booking.verifyGuest(mint())).toEqual({ sessionId, tenantId: 10 });
    expect(() => booking.verifyAccess(mint(), 'customer')).toThrow();
    const customer = booking.signAccess({
      userId: 5,
      tenantId: 10,
      typ: 'customer',
      aud: 'customer',
      tokenVersion: 0,
    });
    expect(() => booking.verifyGuest(customer.token)).toThrow();
    for (const bad of [
      { expiresAt: new Date(Date.now() - 1000) },
      { tenantId: null },
      { tenantId: 0 },
      { sessionId: '5' },
    ])
      expect(() => booking.verifyGuest(mint(bad))).toThrow();
    // Without the customer key pair (every service but booking) none can be made or read.
    expect(() => svc.signGuest({ sessionId, tenantId: 10, expiresAt: new Date() })).toThrow(
      /cannot mint guest/,
    );
    expect(() => svc.verifyGuest(mint())).toThrow();
  });

  test('A17: rotation keeps the previous key verifying; bad or mismatched keys fail at boot', () => {
    const next = pair();
    const rotated = createTokenService({
      audiences: {
        staff: { privateKey: next.privateKey, publicKey: next.publicKey, previousPublicKey: publicKey },
      },
      issuer: 'cbp',
      accessTtlSeconds: 900,
    });
    const old = svc.signAccess({
      userId: 5,
      tenantId: 10,
      typ: 'staff',
      aud: 'staff',
      tokenVersion: 0,
    }).token;
    expect(rotated.verifyAccess(old, 'staff').userId).toBe(5);
    const fresh = rotated.signAccess({
      userId: 5,
      tenantId: 10,
      typ: 'staff',
      aud: 'staff',
      tokenVersion: 0,
    });
    expect(rotated.verifyAccess(fresh.token, 'staff').userId).toBe(5);
    expect(() => svc.verifyAccess(fresh.token, 'staff')).toThrow();
    const make = (pems) => () =>
      createTokenService({ audiences: { staff: pems }, issuer: 'cbp', accessTtlSeconds: 900 });
    expect(make({ privateKey: next.privateKey, publicKey })).toThrow(/does not match/);
    expect(make({ publicKey: 'not a key' })).toThrow(/not a public key/);
    const small = generateKeyPairSync('rsa', {
      modulusLength: 1024,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    expect(make({ publicKey: small.publicKey })).toThrow(/shorter than 2048/);
    const ec = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    expect(make({ publicKey: ec.publicKey })).toThrow(/not an RSA key/);
  });

  test('A17: readAudienceKeys reads the PEM files; previous and private are optional', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const os = require('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbp-keys-'));
    try {
      fs.writeFileSync(path.join(dir, 'pub.pem'), publicKey);
      fs.writeFileSync(path.join(dir, 'priv.pem'), privateKey);
      const pems = readAudienceKeys({
        privateKeyPath: path.join(dir, 'priv.pem'),
        publicKeyPath: path.join(dir, 'pub.pem'),
      });
      expect(pems).toEqual({ privateKey, publicKey, previousPublicKey: undefined });
      const fromFiles = createTokenService({
        audiences: { staff: pems },
        issuer: 'cbp',
        accessTtlSeconds: 900,
      });
      const t = fromFiles.signAccess({
        userId: 5,
        tenantId: 10,
        typ: 'staff',
        aud: 'staff',
        tokenVersion: 0,
      });
      expect(svc.verifyAccess(t.token, 'staff').userId).toBe(5);
      expect(() => readAudienceKeys({ publicKeyPath: path.join(dir, 'missing.pem') })).toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('opaque tokens are 256-bit hex and hashed with sha256', () => {
    const t = newOpaqueToken();
    expect(t.raw).toMatch(/^[0-9a-f]{64}$/);
    expect(newOpaqueToken().raw).not.toBe(t.raw);
    expect(t.hash).toBe(sha256(t.raw));
    expect(t.hash).not.toBe(t.raw);
  });
});
