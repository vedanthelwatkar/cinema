'use strict';
// Shared wiring for backoffice integration tests (real SQL Server, app login, RLS on): an app
// with the real principal loader, a platform admin, and N fresh tenants with logged-in admins.
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { initDb, withSystemContext, getSequelize, QueryTypes } = require('@cbp/db');
const { testEnv } = require('../../../scripts/integration/migrator');
const { suffix } = require('../../../scripts/integration/fixtures');
const { createApp } = require('../src/app');
const { tokens, makeEnv } = require('./helpers');

const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
const generous = { limit: 100000 };
const PASSWORD = 'tenant admin passphrase';

const sql = (text, replacements = {}) =>
  getSequelize().query(text, { replacements, type: QueryTypes.SELECT });

/** @param {object} [extraEnv] e.g. the client procedures' names */
async function setup(tenantCount = 2, extraEnv = {}) {
  initDb(testEnv(), { logger });
  const env = makeEnv(extraEnv);
  const app = createApp(env, {
    tokens,
    limits: {
      global: generous,
      login: generous,
      refresh: generous,
      logout: generous,
      upload: generous,
      userWrites: generous,
    },
  });
  const rootEmail = `root-${suffix()}@example.test`;
  await withSystemContext('test:platform-admin', () =>
    sql(
      `INSERT INTO dbo.[User] (TenantId, Email, PasswordHash, Name, IsPlatformAdmin) OUTPUT INSERTED.Id AS id VALUES (NULL, :e, :h, 'Root', 1)`,
      { e: rootEmail, h: bcrypt.hashSync('platform admin passphrase', 4) },
    ),
  );
  const login = async (email, password) => {
    const res = await request(app).post('/api/admin/auth/login').send({ email, password });
    if (res.status !== 200) throw new Error(`login ${email}: ${res.status}`);
    return `Bearer ${res.body.accessToken}`;
  };
  const platform = await login(rootEmail, 'platform admin passphrase');
  const tenants = [];
  for (let i = 0; i < tenantCount; i += 1) {
    const code = `m-${suffix()}`;
    const email = `admin-${code}@example.test`;
    const res = await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', platform)
      .send({ code, name: `Cinema ${code}`, admin: { email, name: 'Tenant Admin', password: PASSWORD } });
    if (res.status !== 201) throw new Error(`tenant create: ${res.status} ${JSON.stringify(res.body)}`);
    tenants.push({ id: res.body.id, code, adminId: res.body.admin.id, auth: await login(email, PASSWORD) });
  }
  return { app, env, platform, tenants, login, sql };
}

module.exports = { setup, sql, logger, PASSWORD };
