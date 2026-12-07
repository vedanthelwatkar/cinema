'use strict';
// Backoffice against real SQL Server (app login, RLS on): staff auth end-to-end, platform
// tenant create/list/get, list query count independent of page size.
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { initDb, closeDb, withSystemContext, getSequelize, QueryTypes } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { testEnv } = require('../../../scripts/integration/migrator');
const { suffix } = require('../../../scripts/integration/fixtures');
const { createApp } = require('../src/app');
const { tokens, makeEnv } = require('./helpers');

const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
const PW = 'platform admin passphrase';
const generous = { limit: 100000 };
let app;
let platformEmail;
let platformToken;

const sql = (text, replacements = {}) =>
  getSequelize().query(text, { replacements, type: QueryTypes.SELECT });
const cookieOf = (res) =>
  ((res.headers['set-cookie'] || []).find((c) => c.startsWith('cbp_rt=')) || '').split(';')[0];
const login = (email, password) => request(app).post('/api/admin/auth/login').send({ email, password });
const tenantBody = (code, adminEmail) => ({
  code,
  name: `Cinema ${code}`,
  domains: [`${code}.example.test`],
  admin: { email: adminEmail, name: 'Tenant Admin', password: 'tenant admin passphrase' },
});

beforeAll(async () => {
  initDb(testEnv(), { logger });
  app = createApp(makeEnv(), {
    tokens,
    limits: {
      global: generous,
      login: generous,
      refresh: generous,
      logout: generous,
      reset: generous,
      upload: generous,
    },
  });
  platformEmail = `root-${suffix()}@example.test`;
  await withSystemContext('test:platform-admin', () =>
    sql(
      `INSERT INTO dbo.[User] (TenantId, Email, PasswordHash, Name, IsPlatformAdmin) OUTPUT INSERTED.Id AS id VALUES (NULL, :e, :h, 'Root', 1)`,
      { e: platformEmail, h: bcrypt.hashSync(PW, 4) },
    ),
  );
  const res = await login(platformEmail, PW);
  expect(res.status).toBe(200);
  platformToken = res.body.accessToken;
});

afterAll(() => closeDb());

describe('platform tenants', () => {
  let tenantCode;
  let adminEmail;
  let tenantId;

  test('create → 201 with system roles, settings and the first tenant_admin; duplicate code → 409', async () => {
    tenantCode = `c-${suffix()}`;
    adminEmail = `admin-${suffix()}@example.test`;
    const res = await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', `Bearer ${platformToken}`)
      .send(tenantBody(tenantCode, adminEmail));
    expect(res.status).toBe(201);
    tenantId = res.body.id;
    expect(res.body.settings).toMatchObject({ HOLD_TTL_SECONDS: '480' });
    const roles = await withSystemContext('test:check', () =>
      sql('SELECT Name FROM dbo.Role WHERE TenantId = :t ORDER BY Name', { t: tenantId }),
    );
    expect(roles.map((r) => r.Name)).toContain('tenant_admin');
    const audit = await withSystemContext('test:check', () =>
      sql(`SELECT COUNT(*) AS n FROM dbo.AuditLog WHERE TenantId = :t AND Action = 'TENANT_CREATED'`, {
        t: tenantId,
      }),
    );
    expect(audit[0].n).toBe(1);

    const dup = await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', `Bearer ${platformToken}`)
      .send(tenantBody(tenantCode, `x-${suffix()}@example.test`));
    expect(dup.status).toBe(409);
    expect(dup.body.error.details).toMatchObject({ field: 'code' });
  });

  test('the new tenant admin can log in; /me carries the tenant_admin permissions; platform routes → 403', async () => {
    const res = await login(adminEmail, 'tenant admin passphrase');
    expect(res.status).toBe(200);
    const me = await request(app)
      .get('/api/admin/auth/me')
      .set('Authorization', `Bearer ${res.body.accessToken}`);
    expect(me.body).toMatchObject({ tenantId, isPlatformAdmin: false, roles: ['tenant_admin'] });
    expect(me.body.permissions.Settings).toEqual(expect.arrayContaining(['read', 'edit']));
    const forbidden = await request(app)
      .get(`/api/admin/platform/tenants/${tenantId}`)
      .set('Authorization', `Bearer ${res.body.accessToken}`);
    expect(forbidden.status).toBe(403);
  });

  test('get → 200; unknown id → 404', async () => {
    const ok = await request(app)
      .get(`/api/admin/platform/tenants/${tenantId}`)
      .set('Authorization', `Bearer ${platformToken}`);
    expect(ok.status).toBe(200);
    expect(ok.body.domains).toEqual([{ host: `${tenantCode}.example.test`, isPrimary: true }]);
    expect(
      (
        await request(app)
          .get('/api/admin/platform/tenants/2147483647')
          .set('Authorization', `Bearer ${platformToken}`)
      ).status,
    ).toBe(404);
  });

  test('list query count does not grow with page size (no N+1)', async () => {
    for (let i = 0; i < 3; i += 1) {
      await request(app)
        .post('/api/admin/platform/tenants')
        .set('Authorization', `Bearer ${platformToken}`)
        .send(tenantBody(`l-${suffix()}`, `l-${suffix()}@example.test`));
    }
    const counter = startQueryCounter(getSequelize());
    const small = await request(app)
      .get('/api/admin/platform/tenants?pageSize=1')
      .set('Authorization', `Bearer ${platformToken}`);
    const smallCount = counter.count;
    counter.reset();
    const big = await request(app)
      .get('/api/admin/platform/tenants?pageSize=100')
      .set('Authorization', `Bearer ${platformToken}`);
    const bigCount = counter.stop();
    expect(small.status).toBe(200);
    expect(small.body.items).toHaveLength(1);
    expect(big.body.items.length).toBeGreaterThanOrEqual(4);
    expect(bigCount).toBe(smallCount);
  });
});

describe('staff auth', () => {
  let email;
  const password = 'tenant admin passphrase';
  beforeAll(async () => {
    email = `auth-${suffix()}@example.test`;
    const res = await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', `Bearer ${platformToken}`)
      .send(tenantBody(`a-${suffix()}`, email));
    expect(res.status).toBe(201);
  });

  test('refresh rotates; reusing the old token revokes the family (the new one dies too)', async () => {
    const first = await login(email, password);
    const c1 = cookieOf(first);
    const r2 = await request(app).post('/api/admin/auth/refresh').set('Cookie', c1);
    expect(r2.status).toBe(200);
    const c2 = cookieOf(r2);
    expect(c2).not.toBe(c1);
    expect((await request(app).post('/api/admin/auth/refresh').set('Cookie', c1)).status).toBe(401);
    expect((await request(app).post('/api/admin/auth/refresh').set('Cookie', c2)).status).toBe(401);
  });

  test('logout revokes the refresh token', async () => {
    const c = cookieOf(await login(email, password));
    expect((await request(app).post('/api/admin/auth/logout').set('Cookie', c)).status).toBe(204);
    expect((await request(app).post('/api/admin/auth/refresh').set('Cookie', c)).status).toBe(401);
  });

  test('forgot → reset via the emailed token; token single-use; old sessions and access tokens die', async () => {
    const before = await login(email, password);
    await new Promise((r) => setTimeout(r, 1100)); // iat has 1 s resolution
    expect((await request(app).post('/api/admin/auth/forgot-password').send({ email })).status).toBe(202);
    // Forgot-password works after responding: poll the outbox briefly.
    let mail;
    for (let i = 0; i < 50 && !mail; i += 1) {
      [mail] = await withSystemContext('test:read-outbox', () =>
        sql(`SELECT TOP 1 PayloadJson FROM dbo.EmailOutbox WHERE [To] = :email ORDER BY Id DESC`, { email }),
      );
      if (!mail) await new Promise((r) => setTimeout(r, 100));
    }
    // A second request inside the 60 s cooldown queues nothing new.
    await request(app).post('/api/admin/auth/forgot-password').send({ email });
    await new Promise((r) => setTimeout(r, 500));
    const [{ n }] = await withSystemContext('test:read-outbox', () =>
      sql(`SELECT COUNT(*) AS n FROM dbo.EmailOutbox WHERE [To] = :email`, { email }),
    );
    expect(n).toBe(1);
    const token = new URL(JSON.parse(mail.PayloadJson).resetUrl).searchParams.get('token');
    const newPassword = 'a brand new passphrase';
    expect(
      (await request(app).post('/api/admin/auth/reset-password').send({ token, newPassword })).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post('/api/admin/auth/reset-password')
          .send({ token, newPassword: 'yet another passphrase' })
      ).status,
    ).toBe(400);
    expect(
      (await request(app).get('/api/admin/auth/me').set('Authorization', `Bearer ${before.body.accessToken}`))
        .status,
    ).toBe(401);
    expect((await request(app).post('/api/admin/auth/refresh').set('Cookie', cookieOf(before))).status).toBe(
      401,
    );
    expect((await login(email, password)).status).toBe(401);
    expect((await login(email, newPassword)).status).toBe(200);
  });

  test('10 failures lock the account; the right password is refused while locked', async () => {
    const lockEmail = `lock-${suffix()}@example.test`;
    await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', `Bearer ${platformToken}`)
      .send(tenantBody(`k-${suffix()}`, lockEmail));
    for (let i = 0; i < 10; i += 1) expect((await login(lockEmail, 'wrong password!!')).status).toBe(401);
    expect((await login(lockEmail, password)).status).toBe(401);
  });
});
