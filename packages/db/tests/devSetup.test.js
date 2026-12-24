'use strict';
// scripts/dev-setup.js: the .env files a new machine gets, for the real .env.example of every service.
const fs = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');
const { fillEnv } = require('../../../scripts/dev-setup');

const root = path.resolve(__dirname, '../../..');
const example = (dir) => fs.readFileSync(path.join(root, dir, '.env.example'), 'utf8');
const options = { devDir: 'C:/repo/.dev', encryptionKey: 'ab'.repeat(32) };
const source = {
  DB_PASSWORD: `p#a s"s'1`,
  DB_MIGRATION_PASSWORD: 'mig=$2',
  DB_SYSTEM_PASSWORD: 'sys',
  DB_REPORTING_PASSWORD: 'rep',
};
const filled = (dir, src = source) => parseEnv(fillEnv(example(dir), src, options));

test('back office: passwords with special characters read back unchanged, folders and key filled in', () => {
  expect(filled('services/backoffice')).toMatchObject({
    DB_NAME: 'cbp',
    DB_USER: 'cbp_app',
    DB_PASSWORD: source.DB_PASSWORD,
    DB_SYSTEM_PASSWORD: 'sys',
    DB_TRUST_SERVER_CERTIFICATE: 'true',
    UPLOAD_ROOT: 'C:/repo/.dev/uploads',
    UPLOAD_PRIVATE_ROOT: 'C:/repo/.dev/private',
  });
});

test('migrations get the migrator password', () => {
  expect(filled('packages/db').DB_MIGRATION_PASSWORD).toBe('mig=$2');
});

test('without a system password both system lines go, so the service uses its own login', () => {
  const env = filled('services/backoffice', { ...source, DB_SYSTEM_PASSWORD: undefined });
  expect(env).not.toHaveProperty('DB_SYSTEM_USER');
  expect(env).not.toHaveProperty('DB_SYSTEM_PASSWORD');
});

test('reporting uses its own login when it has a password, else the app login', () => {
  expect(filled('services/reporting')).toMatchObject({ DB_USER: 'cbp_reporting', DB_PASSWORD: 'rep' });
  const env = filled('services/reporting', { ...source, DB_REPORTING_PASSWORD: undefined });
  expect(env).toMatchObject({ DB_USER: 'cbp_app', DB_PASSWORD: source.DB_PASSWORD });
});

test('a password with every kind of quote is refused rather than written wrong', () => {
  expect(() => filled('services/backoffice', { ...source, DB_PASSWORD: `'"\`` })).toThrow(/by hand/);
});
