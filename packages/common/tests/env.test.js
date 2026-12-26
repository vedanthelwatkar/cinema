'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadEnv, parts, durationToSeconds } = require('../src/env');

const base = { NODE_ENV: 'development', PORT: '4002' };

describe('env', () => {
  test('applies defaults and converts types', () => {
    const env = loadEnv([parts.base], base);
    expect(env.PORT).toBe(4002);
    expect(env.TRUST_PROXY).toBe(1);
    expect(env.LOG_LEVEL).toBe('info');
    expect(Object.isFrozen(env)).toBe(true);
  });

  test('fails with a clear list of every problem', () => {
    expect(() => loadEnv([parts.base, parts.db], { PORT: 'abc' })).toThrow(
      /Invalid environment configuration/,
    );
    // A6.14: no try/catch that passes when nothing throws.
    let err;
    try {
      loadEnv([parts.base, parts.db], { PORT: 'abc' });
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ code: 'INVALID_ENV' });
    expect(err.message).toMatch(/PORT/);
    expect(err.message).toMatch(/DB_HOST/);
    expect(err.message).toMatch(/DB_PASSWORD/);
  });

  test('production forbids a wildcard CORS origin and requires the encryption key', () => {
    const prod = { ...base, NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: '*' };
    expect(() => loadEnv([parts.base, parts.credentials], prod)).toThrow(
      /CORS_ALLOWED_ORIGINS[\s\S]*CREDENTIALS_ENCRYPTION_KEY/,
    );
  });

  test('B19: old encryption keys are checked at boot, and a bad one is never printed', () => {
    const [a, b] = ['ab'.repeat(32), 'cd'.repeat(32)];
    const load = (v) =>
      loadEnv([parts.base, parts.credentials], { ...base, CREDENTIALS_ENCRYPTION_OLD_KEYS: v })
        .CREDENTIALS_ENCRYPTION_OLD_KEYS_LIST;
    expect(load(undefined)).toEqual([]);
    expect(load('')).toEqual([]);
    expect(load(`${a}, ${b}`)).toEqual([a, b]);
    let err;
    try {
      load(`${a},${b}ef`);
    } catch (e) {
      err = e;
    }
    expect(err.message).toMatch(/CREDENTIALS_ENCRYPTION_OLD_KEYS" must be keys of 64 hex/);
    expect(err.message).not.toContain(a);
  });

  test('D105, D106: services listen on this machine only unless HOST says otherwise', () => {
    const prod = { ...base, NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: 'https://admin.example.test' };
    expect(loadEnv([parts.base], base).HOST).toBe('127.0.0.1');
    expect(loadEnv([parts.base], prod).HOST).toBe('127.0.0.1');
    expect(loadEnv([parts.base], { ...prod, HOST: '0.0.0.0' }).HOST).toBe('0.0.0.0');
    expect(() => loadEnv([parts.base], { ...prod, HOST: 'my server' })).toThrow(/HOST/);
  });

  test('D135: the payment environment is test money unless set, and production must say which', () => {
    const load = (extra) => loadEnv([parts.gateway], { ...base, ...extra }).PAYMENT_ENVIRONMENT;
    expect(load()).toBe('SANDBOX');
    expect(load({ PAYMENT_ENVIRONMENT: 'PRODUCTION' })).toBe('PRODUCTION');
    expect(load({ NODE_ENV: 'production', PAYMENT_ENVIRONMENT: 'SANDBOX' })).toBe('SANDBOX');
    for (const wrong of [{ NODE_ENV: 'production' }, { PAYMENT_ENVIRONMENT: 'LIVE' }])
      expect(() => load(wrong)).toThrow(/PAYMENT_ENVIRONMENT/);
  });

  test('R11: production requires at least one CORS origin (missing or empty fails the boot)', () => {
    const prod = { ...base, NODE_ENV: 'production' };
    expect(() => loadEnv([parts.base], prod)).toThrow(/CORS_ALLOWED_ORIGINS/);
    expect(() => loadEnv([parts.base], { ...prod, CORS_ALLOWED_ORIGINS: '' })).toThrow(
      /CORS_ALLOWED_ORIGINS/,
    );
    expect(() => loadEnv([parts.base], { ...prod, CORS_ALLOWED_ORIGINS: ' , ' })).toThrow(
      /CORS_ALLOWED_ORIGINS/,
    );
    expect(() =>
      loadEnv([parts.base], { ...prod, CORS_ALLOWED_ORIGINS: 'https://admin.example.test,null' }),
    ).toThrow(/CORS_ALLOWED_ORIGINS/);
    const ok = loadEnv([parts.base], { ...prod, CORS_ALLOWED_ORIGINS: 'https://admin.example.test' });
    expect(ok.CORS_ALLOWED_ORIGINS_LIST).toEqual(['https://admin.example.test']);
    expect(loadEnv([parts.base], base).CORS_ALLOWED_ORIGINS_LIST).toEqual([]);
  });

  test('timeouts must stay within a third of the idempotency abandon threshold', () => {
    const env = loadEnv([parts.base], base);
    expect(env.IDEMPOTENCY_STALE_SECONDS).toBe(300);
    expect(env.HTTP_REQUEST_TIMEOUT_MS).toBe(30000);
    expect(() => loadEnv([parts.base], { ...base, OUTBOUND_TIMEOUT_MS: '100001' })).toThrow(
      /OUTBOUND_TIMEOUT_MS/,
    );
    expect(() =>
      loadEnv([parts.base], { ...base, IDEMPOTENCY_STALE_SECONDS: '60', DB_REQUEST_TIMEOUT_MS: '30000' }),
    ).toThrow(/DB_REQUEST_TIMEOUT_MS/);
    expect(
      loadEnv([parts.base], {
        ...base,
        IDEMPOTENCY_STALE_SECONDS: '60',
        HTTP_REQUEST_TIMEOUT_MS: '20000',
        DB_REQUEST_TIMEOUT_MS: '20000',
        OUTBOUND_TIMEOUT_MS: '20000',
      }).HTTP_REQUEST_TIMEOUT_MS,
    ).toBe(20000);
  });

  test('bcrypt cost must be at least 12 outside tests', () => {
    const sign = {};
    expect(() => loadEnv([parts.base, parts.sessions], { ...base, ...sign, BCRYPT_COST: '10' })).toThrow(
      /BCRYPT_COST/,
    );
    expect(
      loadEnv([parts.base, parts.sessions], { ...base, ...sign, NODE_ENV: 'test', BCRYPT_COST: '4' })
        .BCRYPT_COST,
    ).toBe(4);
  });

  test.each([
    ['the same folder', '/srv/cbp/uploads'],
    ['inside the public one', '/srv/cbp/uploads/private'],
    ['around the public one', '/srv/cbp'],
    ['the same through ..', '/srv/cbp/x/../uploads/'],
  ])('N8: the private upload folder may not be %s', (_name, UPLOAD_PRIVATE_ROOT) => {
    expect(() =>
      loadEnv([parts.upload, parts.privateUpload], { UPLOAD_ROOT: '/srv/cbp/uploads', UPLOAD_PRIVATE_ROOT }),
    ).toThrow(/separate folders/);
  });

  test('N8: a link does not hide that one folder is inside the other', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbp-env-'));
    try {
      fs.mkdirSync(path.join(dir, 'real'));
      // junction: the link type Windows allows without admin rights (ignored elsewhere)
      fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'), 'junction');
      expect(() =>
        loadEnv([parts.upload, parts.privateUpload], {
          UPLOAD_ROOT: path.join(dir, 'link'),
          UPLOAD_PRIVATE_ROOT: path.join(dir, 'real', 'not-made-yet', 'private'),
        }),
      ).toThrow(/separate folders/);
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });

  test('N8: a private folder beside the public one is fine, also with a name that starts like it', () => {
    for (const UPLOAD_PRIVATE_ROOT of ['/srv/cbp/private', '/srv/cbp/uploads-private', '/srv/cbp/..private'])
      expect(
        loadEnv([parts.upload, parts.privateUpload], { UPLOAD_ROOT: '/srv/cbp/uploads', UPLOAD_PRIVATE_ROOT })
          .UPLOAD_PRIVATE_ROOT,
      ).toBe(UPLOAD_PRIVATE_ROOT);
  });

  test('UPLOAD_ROOT must be absolute', () => {
    expect(() => loadEnv([parts.upload], { UPLOAD_ROOT: 'uploads' })).toThrow(/UPLOAD_ROOT/);
  });

  test('splits CORS origins', () => {
    const env = loadEnv([parts.base], { ...base, CORS_ALLOWED_ORIGINS: 'http://a.test, http://b.test' });
    expect(env.CORS_ALLOWED_ORIGINS_LIST).toEqual(['http://a.test', 'http://b.test']);
  });

  test('durationToSeconds', () => {
    expect(durationToSeconds('15m')).toBe(900);
    expect(durationToSeconds('30d')).toBe(2592000);
    expect(() => durationToSeconds('15')).toThrow();
  });

  test('A2.5: NODE_ENV has no default (a deploy without it must not run as development)', () => {
    expect(() => loadEnv([parts.base], { PORT: '4002' })).toThrow(/NODE_ENV/);
  });

  test('A2.8: token lifetimes are bounded; a refresh family has an absolute lifetime', () => {
    const sign = { ...base, JWT_STAFF_PUBLIC_KEY_PATH: '/p' };
    const load = (extra) => loadEnv([parts.base, parts.jwtVerify, parts.sessions], { ...sign, ...extra });
    expect(() => load({ ACCESS_TOKEN_TTL: '0s' })).toThrow(/ACCESS_TOKEN_TTL/);
    expect(() => load({ ACCESS_TOKEN_TTL: '30d' })).toThrow(/ACCESS_TOKEN_TTL/);
    expect(() => load({ REFRESH_TOKEN_TTL: '400d' })).toThrow(/REFRESH_TOKEN_TTL/);
    expect(() => load({ REFRESH_TOKEN_TTL: '30d', REFRESH_FAMILY_MAX_AGE: '7d' })).toThrow(
      /REFRESH_FAMILY_MAX_AGE/,
    );
    const env = load({});
    expect(env.ACCESS_TOKEN_TTL_SECONDS).toBe(900);
    expect(env.REFRESH_FAMILY_MAX_AGE_SECONDS).toBe(90 * 86400);
  });

  test('A14/A2.6: .env is never read in production', () => {
    const { loadDotEnv } = require('../src/env');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cbp-env-')), '.env');
    fs.writeFileSync(file, 'CBP_DOTENV_PROBE=1\n');
    const saved = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      expect(loadDotEnv(file)).toBe(false);
      process.env.NODE_ENV = 'test';
      // (Jest sandboxes process.env, so the loaded value itself isn't visible here.)
      expect(loadDotEnv(file)).toBe(true);
    } finally {
      process.env.NODE_ENV = saved;
      delete process.env.CBP_DOTENV_PROBE;
    }
  });
  test('A2.3: per-audience keys; the old single-key names are refused at boot', () => {
    const staff = { ...base, JWT_STAFF_PUBLIC_KEY_PATH: '/sp', JWT_STAFF_PRIVATE_KEY_PATH: '/sk' };
    expect(loadEnv([parts.base, parts.jwtVerify, parts.staffSigning], staff)).toMatchObject({
      JWT_STAFF_PRIVATE_KEY_PATH: '/sk',
    });
    expect(() =>
      loadEnv([parts.base, parts.jwtVerify, parts.staffSigning], { ...staff, JWT_PRIVATE_KEY_PATH: '/k' }),
    ).toThrow(/JWT_PRIVATE_KEY_PATH" was renamed/);
    expect(() => loadEnv([parts.base, parts.jwtVerify], { ...base, JWT_PUBLIC_KEY_PATH: '/p' })).toThrow(
      /JWT_STAFF_PUBLIC_KEY_PATH/,
    );
    // booking: the customer pair, and no staff private key in its schema at all
    const booking = loadEnv([parts.base, parts.jwtVerify, parts.customerKeys], {
      ...base,
      JWT_STAFF_PUBLIC_KEY_PATH: '/sp',
      JWT_STAFF_PRIVATE_KEY_PATH: '/sk',
      JWT_CUSTOMER_PUBLIC_KEY_PATH: '/cp',
      JWT_CUSTOMER_PRIVATE_KEY_PATH: '/ck',
    });
    expect(booking).not.toHaveProperty('JWT_STAFF_PRIVATE_KEY_PATH');
    expect(() =>
      loadEnv([parts.base, parts.jwtVerify, parts.customerKeys], {
        ...base,
        JWT_STAFF_PUBLIC_KEY_PATH: '/sp',
      }),
    ).toThrow(/JWT_CUSTOMER_PRIVATE_KEY_PATH/);
  });

  test('A45/A48: pool defaults, per-service defaults, and timeouts that fit inside the abandon window', () => {
    const db = { DB_HOST: 'h', DB_NAME: 'n', DB_USER: 'u', DB_PASSWORD: 'p' };
    const env = loadEnv([parts.base, parts.db], { ...base, ...db });
    expect(env).toMatchObject({
      DB_POOL_MAX: 15,
      DB_POOL_MIN: 2,
      DB_POOL_ACQUIRE_MS: 5000,
      DB_POOL_IDLE_MS: 60000,
      DB_CONNECT_TIMEOUT_MS: 10000,
      MAX_IN_FLIGHT_REQUESTS: 200,
      RATE_LIMIT_PER_IP_PER_MIN: 300,
    });
    const booking = loadEnv(
      [parts.base, parts.db],
      { ...base, ...db, DB_POOL_MIN: '1' },
      {
        defaults: { DB_POOL_MAX: 40, DB_POOL_MIN: 5 },
      },
    );
    expect(booking).toMatchObject({ DB_POOL_MAX: 40, DB_POOL_MIN: 1 }); // the environment wins
    // 2 × 9 s + 10 s + 10 s = 38 s ≥ 30 s: a slow attempt could outlive its key.
    const tight = {
      ...base,
      ...db,
      IDEMPOTENCY_STALE_SECONDS: '30',
      DB_POOL_ACQUIRE_MS: '9000',
      DB_REQUEST_TIMEOUT_MS: '10000',
      OUTBOUND_TIMEOUT_MS: '10000',
      HTTP_REQUEST_TIMEOUT_MS: '10000',
    };
    expect(() => loadEnv([parts.base, parts.db], tight)).toThrow(/DB_POOL_ACQUIRE_MS/);
    expect(loadEnv([parts.base, parts.db], { ...tight, DB_POOL_ACQUIRE_MS: '4000' }).DB_POOL_ACQUIRE_MS).toBe(
      4000,
    );
  });
});

describe('the mail server (D143)', () => {
  const smtp = (values) => loadEnv([parts.smtp, parts.logos], values);
  const full = {
    SMTP_HOST: 'mail.test',
    SMTP_FROM: 'a@b.test',
    SMTP_REDIRECT_TO: 't@b.test',
    UPLOAD_ROOT: '/srv/cbp/uploads',
  };

  test('none is fine, also with the empty lines of the example file', () => {
    expect(smtp({})).toMatchObject({ SMTP_PORT: 587 });
    expect(
      smtp({ SMTP_HOST: '', SMTP_PORT: '', SMTP_FROM: '', SMTP_PASSWORD: '', UPLOAD_ROOT: '' }),
    ).toMatchObject({
      SMTP_PORT: 587,
    });
  });

  test('with a host the sender and the folder of logos are required, with a user the password', () => {
    expect(smtp({ ...full, SMTP_FROM: 'Star Cinemas <a@b.test>' }).SMTP_FROM).toBe('Star Cinemas <a@b.test>');
    for (const [wrong, name] of [
      [{ SMTP_FROM: '' }, /SMTP_FROM/],
      [{ SMTP_FROM: undefined }, /SMTP_FROM/],
      [{ SMTP_FROM: 'nobody' }, /SMTP_FROM/],
      [{ SMTP_FROM: 'A <a@b.test>\nBcc: c@d.test' }, /SMTP_FROM/],
      [{ UPLOAD_ROOT: '' }, /UPLOAD_ROOT/],
      [{ UPLOAD_ROOT: 'uploads' }, /UPLOAD_ROOT/],
      [{ SMTP_REDIRECT_TO: '' }, /SMTP_REDIRECT_TO/],
      [{ SMTP_REDIRECT_TO: undefined }, /SMTP_REDIRECT_TO/],
      [{ SMTP_USER: 'u' }, /SMTP_PASSWORD/],
      [{ SMTP_USER: 'u', SMTP_PASSWORD: '' }, /SMTP_PASSWORD/],
    ])
      expect(() => smtp({ ...full, ...wrong })).toThrow(name);
    expect(smtp({ ...full, SMTP_USER: 'u', SMTP_PASSWORD: 'p' }).SMTP_USER).toBe('u');
  });
});
