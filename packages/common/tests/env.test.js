'use strict';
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
    try {
      loadEnv([parts.base, parts.db], { PORT: 'abc' });
    } catch (err) {
      expect(err.code).toBe('INVALID_ENV');
      expect(err.message).toMatch(/PORT/);
      expect(err.message).toMatch(/DB_HOST/);
      expect(err.message).toMatch(/DB_PASSWORD/);
    }
  });

  test('production forbids a wildcard CORS origin and requires the encryption key', () => {
    const prod = { ...base, NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: '*' };
    expect(() => loadEnv([parts.base, parts.credentials], prod)).toThrow(
      /CORS_ALLOWED_ORIGINS[\s\S]*CREDENTIALS_ENCRYPTION_KEY/,
    );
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
    const sign = { JWT_PRIVATE_KEY_PATH: '/k' };
    expect(() => loadEnv([parts.base, parts.jwtSign], { ...base, ...sign, BCRYPT_COST: '10' })).toThrow(
      /BCRYPT_COST/,
    );
    expect(
      loadEnv([parts.base, parts.jwtSign], { ...base, ...sign, NODE_ENV: 'test', BCRYPT_COST: '4' })
        .BCRYPT_COST,
    ).toBe(4);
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
});
