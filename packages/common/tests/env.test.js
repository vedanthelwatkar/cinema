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
