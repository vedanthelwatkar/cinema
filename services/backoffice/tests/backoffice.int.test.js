'use strict';
// Backoffice against real SQL Server (app login, RLS on): staff auth end-to-end, platform
// tenant create/list/get, list query count independent of page size.
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { initDb, closeDb, withSystemContext, withTransaction, getSequelize, QueryTypes } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { testEnv } = require('../../../scripts/integration/migrator');
const { suffix } = require('../../../scripts/integration/fixtures');
const { createApp } = require('../src/app');
const { tokens, makeEnv, SAME_ORIGIN } = require('./helpers');
const { acceptInvite } = require('./intSetup');

const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
const PW = 'platform admin passphrase';
const generous = { limit: 100000 };
let app;
let env;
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
  admin: { email: adminEmail, name: 'Tenant Admin' },
});

beforeAll(async () => {
  initDb(testEnv(), { logger });
  env = makeEnv();
  app = createApp(env, {
    tokens,
    limits: {
      global: generous,
      login: generous,
      refresh: generous,
      logout: generous,
      reset: generous,
      forgot: generous,
      upload: generous,
      userWrites: generous,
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

  test('create → 201 with system roles, settings, default tiers and ratings and the first tenant_admin; duplicate code → 409', async () => {
    tenantCode = `c-${suffix()}`;
    adminEmail = `admin-${suffix()}@example.test`;
    const res = await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', `Bearer ${platformToken}`)
      .send(tenantBody(tenantCode, adminEmail));
    expect(res.status).toBe(201);
    tenantId = res.body.id;
    // A2.13: invited, with no usable password until the invite is accepted.
    expect(res.body.admin).toMatchObject({ email: adminEmail, invited: true });
    expect((await login(adminEmail, 'tenant admin passphrase')).status).toBe(401);
    const [stored] = await withSystemContext('test:check', () =>
      sql('SELECT PasswordHash FROM dbo.[User] WHERE Email = :e', { e: adminEmail }),
    );
    expect(stored.PasswordHash).toBe('!INVITED');
    await acceptInvite(app, env, adminEmail);
    expect(res.body.settings).toMatchObject({ HOLD_TTL_SECONDS: '480' });
    const roles = await withSystemContext('test:check', () =>
      sql('SELECT Name FROM dbo.Role WHERE TenantId = :t ORDER BY Name', { t: tenantId }),
    );
    expect(roles.map((r) => r.Name)).toContain('tenant_admin');
    // Scope v2: default cinema tiers and ratings come with the tenant.
    const defaults = await withSystemContext('test:check', () =>
      sql(
        `SELECT 'tier' AS kind, Code FROM dbo.CinemaTier WHERE TenantId = :t
         UNION ALL SELECT 'rating', Code FROM dbo.CinemaRating WHERE TenantId = :t ORDER BY kind, Code`,
        { t: tenantId },
      ),
    );
    expect(defaults.map((r) => `${r.kind}:${r.Code}`)).toEqual([
      'rating:A_PLUS',
      'rating:B_PLUS',
      'rating:C',
      'rating:C_PLUS',
      'tier:TIER_1',
      'tier:TIER_2',
      'tier:TIER_3',
      'tier:TIER_4',
    ]);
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

  test('A71: a duplicate host or admin email is 409 DUPLICATE and nothing of the new tenant is left', async () => {
    const first = `d-${suffix()}`;
    const firstEmail = `d-${suffix()}@example.test`;
    const created = await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', `Bearer ${platformToken}`)
      .send(tenantBody(first, firstEmail));
    expect(created.status).toBe(201);
    const leftovers = (code, email) =>
      withSystemContext('test:tenant-rollback', async () => ({
        tenants: (await sql('SELECT Id FROM dbo.Tenant WHERE Code = :code', { code })).length,
        users: (await sql('SELECT Id FROM dbo.[User] WHERE Email = :email', { email })).length,
      }));
    // The tenant row and the admin are inserted before the clashing domain: all rolled back.
    const hostCode = `e-${suffix()}`;
    const hostEmail = `e-${suffix()}@example.test`;
    const host = await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', `Bearer ${platformToken}`)
      .send({ ...tenantBody(hostCode, hostEmail), domains: [`${first}.example.test`] });
    expect(host.status).toBe(409);
    expect(host.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'domains' } });
    expect(await leftovers(hostCode, hostEmail)).toEqual({ tenants: 0, users: 0 });
    // Same for an admin email already used by another tenant's user.
    const emailCode = `f-${suffix()}`;
    const email = await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', `Bearer ${platformToken}`)
      .send(tenantBody(emailCode, firstEmail));
    expect(email.status).toBe(409);
    expect(email.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'admin.email' } });
    expect(await leftovers(emailCode, firstEmail)).toEqual({ tenants: 0, users: 1 });
  });

  test('R29: default time zone comes from the TimeZone table: a zone added there is accepted, an inactive or unknown one is 400', async () => {
    await withSystemContext('test:zones', () =>
      getSequelize().query(
        `IF NOT EXISTS (SELECT 1 FROM dbo.TimeZone WHERE IanaName = 'Asia/Kathmandu')
           INSERT INTO dbo.TimeZone (IanaName, DisplayName, UtcOffsetMinutes) VALUES ('Asia/Kathmandu', N'Nepal', 345);
         IF NOT EXISTS (SELECT 1 FROM dbo.TimeZone WHERE IanaName = 'Pacific/Fiji')
           INSERT INTO dbo.TimeZone (IanaName, DisplayName, UtcOffsetMinutes, IsActive) VALUES ('Pacific/Fiji', N'Fiji', 720, 0);
         UPDATE dbo.TimeZone SET IsActive = 0 WHERE IanaName = 'Pacific/Fiji';`,
      ),
    );
    const create = (defaultTimeZone) =>
      request(app)
        .post('/api/admin/platform/tenants')
        .set('Authorization', `Bearer ${platformToken}`)
        .send({ ...tenantBody(`z-${suffix()}`, `z-${suffix()}@example.test`), defaultTimeZone });
    const ok = await create('Asia/Kathmandu');
    expect(ok.status).toBe(201);
    expect(ok.body.defaultTimeZone).toBe('Asia/Kathmandu');
    for (const zone of ['Pacific/Fiji', 'Mars/Olympus', 'Asia/Calcutta']) {
      const res = await create(zone);
      expect(res.status).toBe(400);
      expect(res.body.error.details[0]).toMatchObject({ path: 'body.defaultTimeZone' });
    }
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
    await acceptInvite(app, env, email);
  });

  // Regression guard for the review's logout/refresh race. It passed before the user lock was
  // added too (SQL Server already revoked the successor here); the lock is kept for lock order.
  test('logout waits for a refresh in flight and revokes its new token too', async () => {
    const system = require('@cbp/db/system');
    const { randomBytes, createHash } = require('node:crypto');
    await login(email, password);
    const [tok] = await withSystemContext('test:family', () =>
      sql(
        `SELECT TOP 1 r.Id, r.FamilyId, r.TenantId, r.UserId FROM dbo.RefreshToken r JOIN dbo.[User] u ON u.Id = r.UserId
          WHERE u.Email = :email AND r.RevokedAtUtc IS NULL ORDER BY r.Id DESC`,
        { email },
      ),
    );
    let reach;
    let release;
    const reached = new Promise((r) => (reach = r));
    const opened = new Promise((r) => (release = r));
    const hash = createHash('sha256').update(randomBytes(32)).digest('hex');
    // A rotation in flight (as rotateRefreshToken does it): user row locked, the presented token
    // marked ROTATED, its successor inserted, not yet committed.
    const rotation = withTransaction({ tenantId: tok.TenantId, userId: tok.UserId }, async () => {
      await sql('SELECT Id FROM dbo.[User] WITH (UPDLOCK, ROWLOCK) WHERE Id = :u AND TenantId = :t', {
        u: tok.UserId,
        t: tok.TenantId,
      });
      await getSequelize().query(
        `UPDATE dbo.RefreshToken SET RevokedAtUtc = SYSUTCDATETIME(), RevokedReason = 'ROTATED'
          WHERE Id = :id AND TenantId = :t`,
        { replacements: { id: tok.Id, t: tok.TenantId } },
      );
      await sql(
        `INSERT INTO dbo.RefreshToken (TenantId, UserId, TokenHash, FamilyId, ExpiresAtUtc)
         OUTPUT INSERTED.Id AS id VALUES (:t, :u, :h, :f, DATEADD(DAY, 1, SYSUTCDATETIME()))`,
        { t: tok.TenantId, u: tok.UserId, h: hash, f: tok.FamilyId },
      );
      reach();
      await opened;
    });
    await reached;
    const logout = system.revokeRefreshFamily({
      familyId: tok.FamilyId,
      tenantId: tok.TenantId,
      userId: tok.UserId,
      reason: 'LOGOUT',
    });
    let done = false;
    logout.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 700));
    expect(done).toBe(false); // waits on the user row the rotation holds
    release();
    await rotation;
    await logout;
    const [successor] = await withSystemContext('test:successor', () =>
      sql('SELECT RevokedReason FROM dbo.RefreshToken WHERE TokenHash = :h', { h: hash }),
    );
    expect(successor.RevokedReason).toBe('LOGOUT');
  });

  const refresh = (cookie) =>
    request(app).post('/api/admin/auth/refresh').set(SAME_ORIGIN).set('Cookie', cookie);
  const me = async (token) =>
    (await request(app).get('/api/admin/auth/me').set('Authorization', `Bearer ${token}`)).status;
  /** Every rotation so far happened a minute ago, i.e. before the grace period. */
  const ageRotations = () =>
    withSystemContext('test:age-rotations', () =>
      getSequelize().query(
        `UPDATE r SET RevokedAtUtc = DATEADD(MINUTE, -1, r.RevokedAtUtc)
           FROM dbo.RefreshToken r JOIN dbo.[User] u ON u.Id = r.UserId
          WHERE u.Email = :email AND r.RevokedReason = 'ROTATED'`,
        { replacements: { email } },
      ),
    );

  test('refresh rotates; reusing the old token later revokes the family (the new one dies too)', async () => {
    const c1 = cookieOf(await login(email, password));
    const r2 = await refresh(c1);
    expect(r2.status).toBe(200);
    expect(await me(r2.body.accessToken)).toBe(200);
    const c2 = cookieOf(r2);
    expect(c2).not.toBe(c1);
    await ageRotations();
    expect((await refresh(c1)).status).toBe(401);
    expect((await refresh(c2)).status).toBe(401);
    // A6: the access token the thief (or the owner) got from the family dies with it.
    expect(await me(r2.body.accessToken)).toBe(401);
    // D87: replaying it again must not sign the owner's next session out.
    const next = await login(email, password);
    expect((await refresh(c1)).status).toBe(401);
    expect(await me(next.body.accessToken)).toBe(200);
  });

  test('D87: two tabs refreshing with one token, or a lost answer, stay signed in with one live token', async () => {
    const c1 = cookieOf(await login(email, password));
    const both = await Promise.all([refresh(c1), refresh(c1)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    const again = await refresh(c1); // the answer got lost: the same token once more
    expect(again.status).toBe(200);
    expect(await me(again.body.accessToken)).toBe(200);
    const live = await withSystemContext('test:live-tokens', () =>
      sql(
        `SELECT r.Id FROM dbo.RefreshToken r
          WHERE r.RevokedAtUtc IS NULL
            AND r.FamilyId = (SELECT TOP 1 x.FamilyId FROM dbo.RefreshToken x JOIN dbo.[User] u ON u.Id = x.UserId
                               WHERE u.Email = :email ORDER BY x.Id DESC)`,
        { email },
      ),
    );
    expect(live).toHaveLength(1);
    expect((await refresh(cookieOf(again))).status).toBe(200);
    // Signed out: the grace period does not bring the session back.
    const last = cookieOf(await refresh(c1));
    await request(app).post('/api/admin/auth/logout').set(SAME_ORIGIN).set('Cookie', last);
    expect((await refresh(c1)).status).toBe(401);
  });

  test('logout revokes the refresh token and the access tokens already issued, audited (A6, A35)', async () => {
    const signedIn = await login(email, password);
    const c = cookieOf(signedIn);
    expect(
      (
        await request(app)
          .get('/api/admin/auth/me')
          .set('Authorization', `Bearer ${signedIn.body.accessToken}`)
      ).status,
    ).toBe(200);
    expect((await request(app).post('/api/admin/auth/logout').set(SAME_ORIGIN).set('Cookie', c)).status).toBe(
      204,
    );
    expect(
      (await request(app).post('/api/admin/auth/refresh').set(SAME_ORIGIN).set('Cookie', c)).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/admin/auth/me')
          .set('Authorization', `Bearer ${signedIn.body.accessToken}`)
      ).status,
    ).toBe(401);
    // D87: the dead cookie again signs nobody out and leaves no second audit row
    const next = await login(email, password);
    expect((await request(app).post('/api/admin/auth/logout').set(SAME_ORIGIN).set('Cookie', c)).status).toBe(
      204,
    );
    expect(
      (await request(app).get('/api/admin/auth/me').set('Authorization', `Bearer ${next.body.accessToken}`))
        .status,
    ).toBe(200);
    const [{ n }] = await withSystemContext('test:read-audit', () =>
      sql(
        `SELECT COUNT(*) AS n FROM dbo.AuditLog a JOIN dbo.[User] u ON u.Id = a.UserId
          WHERE u.Email = :email AND a.Action = 'LOGOUT'`,
        { email },
      ),
    );
    expect(n).toBeGreaterThanOrEqual(1);
  });

  test('A2.8: a refresh family ends at its absolute expiry, however recently it rotated', async () => {
    const c = cookieOf(await login(email, password));
    await withSystemContext('test:age-family', () =>
      sql(
        `UPDATE r SET FamilyExpiresAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME())
           FROM dbo.RefreshToken r JOIN dbo.[User] u ON u.Id = r.UserId
          WHERE u.Email = :email AND r.RevokedAtUtc IS NULL`,
        { email },
      ),
    );
    expect(
      (await request(app).post('/api/admin/auth/refresh').set(SAME_ORIGIN).set('Cookie', c)).status,
    ).toBe(401);
  });

  test('forgot → reset via the emailed token; token single-use; old sessions and access tokens die', async () => {
    const before = await login(email, password);
    expect((await request(app).post('/api/admin/auth/forgot-password').send({ email })).status).toBe(202);
    // Forgot-password works after responding: poll the outbox briefly.
    let mail;
    for (let i = 0; i < 50 && !mail; i += 1) {
      [mail] = await withSystemContext('test:read-outbox', () =>
        sql(
          `SELECT TOP 1 PayloadJson FROM dbo.EmailOutbox WHERE [To] = :email AND TemplateKey = 'PASSWORD_RESET' ORDER BY Id DESC`,
          { email },
        ),
      );
      if (!mail) await new Promise((r) => setTimeout(r, 100));
    }
    // A second request inside the 60 s cooldown queues nothing new.
    await request(app).post('/api/admin/auth/forgot-password').send({ email });
    await new Promise((r) => setTimeout(r, 500));
    const [{ n }] = await withSystemContext('test:read-outbox', () =>
      sql(
        `SELECT COUNT(*) AS n FROM dbo.EmailOutbox WHERE [To] = :email AND TemplateKey = 'PASSWORD_RESET'`,
        {
          email,
        },
      ),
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
    expect(
      (await request(app).post('/api/admin/auth/refresh').set(SAME_ORIGIN).set('Cookie', cookieOf(before)))
        .status,
    ).toBe(401);
    expect((await login(email, password)).status).toBe(401);
    expect((await login(email, newPassword)).status).toBe(200);
  });

  test('one IP is slowed down after a few failures; a concurrent burst from many IPs locks the account (A2.2, A9)', async () => {
    const lockEmail = `lock-${suffix()}@example.test`;
    await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', `Bearer ${platformToken}`)
      .send(tenantBody(`k-${suffix()}`, lockEmail));
    await acceptInvite(app, env, lockEmail);
    const from = (ip, pw) =>
      request(app)
        .post('/api/admin/auth/login')
        .set('X-Forwarded-For', ip)
        .send({ email: lockEmail, password: pw });
    for (let i = 0; i < 5; i += 1) expect((await from('10.9.0.1', 'wrong password!!')).status).toBe(401);
    expect((await from('10.9.0.1', password)).status).toBe(401); // throttled, even with the right password
    expect((await from('10.9.0.2', password)).status).toBe(200); // another IP: fine, and it resets the count
    // A9: every attempt is counted before its password check, so a burst can't overshoot the lock.
    const burst = Array.from({ length: 60 }, (_, i) =>
      from(`10.8.${Math.floor(i / 200)}.${i % 200}`, 'wrong password!!'),
    );
    for (const res of await Promise.all(burst)) expect(res.status).toBe(401);
    const [{ FailedLoginCount: n }] = await withSystemContext('test:lock-count', () =>
      sql('SELECT FailedLoginCount FROM dbo.[User] WHERE Email = :e', { e: lockEmail }),
    );
    expect(n).toBe(60);
    expect((await from('10.7.0.1', password)).status).toBe(401); // locked account-wide
  });
});

describe('R10: reset and invite links die with the account or the tenant', () => {
  const { sha256 } = require('@cbp/common/auth/tokens');
  let tenantId;
  let userId;
  const email = `r10-${suffix()}@example.test`;
  const issue = async (t = tenantId) => {
    const raw = require('node:crypto').randomBytes(32).toString('hex');
    await withSystemContext('test:r10-token', () =>
      sql(
        `INSERT INTO dbo.PasswordResetToken (TenantId, UserId, TokenHash, ExpiresAtUtc) OUTPUT INSERTED.Id AS id
         VALUES (:t, :u, :h, DATEADD(HOUR, 1, SYSUTCDATETIME()))`,
        { t, u: userId, h: sha256(raw) },
      ),
    );
    return raw;
  };
  const reset = (token) =>
    request(app).post('/api/admin/auth/reset-password').send({ token, newPassword: 'r10 fresh passphrase' });
  const setStatus = (table, id, status) =>
    withSystemContext('test:r10-status', () =>
      sql(`UPDATE dbo.${table} SET Status = :s OUTPUT INSERTED.Id AS id WHERE Id = :id`, { s: status, id }),
    );

  beforeAll(async () => {
    const res = await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', `Bearer ${platformToken}`)
      .send(tenantBody(`r-${suffix()}`, email));
    expect(res.status).toBe(201);
    await acceptInvite(app, env, email);
    [{ TenantId: tenantId, Id: userId }] = await withSystemContext('test:r10-user', () =>
      sql('SELECT Id, TenantId FROM dbo.[User] WHERE Email = :email', { email }),
    );
  });

  test('control: an active user in an active tenant can', async () => {
    expect((await reset(await issue())).status).toBe(200);
  });

  test('an inactive user cannot use a reset link', async () => {
    const token = await issue();
    await setStatus('[User]', userId, 'INACTIVE');
    try {
      expect((await reset(token)).status).toBe(400);
    } finally {
      await setStatus('[User]', userId, 'ACTIVE');
    }
  });

  test('a token whose tenant differs from its user’s (NULL here) cannot even be stored (R16, A41)', async () => {
    // TenantKey = ISNULL(TenantId, 0) makes the composite FK check the NULL case too; the app's
    // own tenant-equality check stays as the first wall.
    await expect(issue(null)).rejects.toThrow(/FK_PasswordResetToken_UserTenantKey/);
  });

  test('a suspended tenant’s user cannot use a reset link', async () => {
    const token = await issue();
    await setStatus('Tenant', tenantId, 'SUSPENDED');
    try {
      expect((await reset(token)).status).toBe(400);
    } finally {
      await setStatus('Tenant', tenantId, 'ACTIVE');
    }
  });

  describe('creating a link (A30, A2.14)', () => {
    const system = require('@cbp/db/system');
    const create = (extra = {}) =>
      system.createPasswordReset({
        userId,
        tenantId,
        tokenHash: sha256(require('node:crypto').randomBytes(32).toString('hex')),
        ttlMinutes: 30,
        to: email,
        payloadJson: '{}',
        cooldownSeconds: 0,
        ...extra,
      });
    const clear = () =>
      withSystemContext('test:a30-clear', () =>
        sql('DELETE FROM dbo.PasswordResetToken OUTPUT DELETED.Id AS id WHERE UserId = :u', { u: userId }),
      );
    beforeEach(clear);

    test('only for the address the user has now, while user and tenant are active', async () => {
      expect(await create({ to: 'someone-else@example.test' })).toBe(false); // email corrected meanwhile
      await setStatus('[User]', userId, 'INACTIVE');
      try {
        expect(await create()).toBe(false);
      } finally {
        await setStatus('[User]', userId, 'ACTIVE');
      }
      await setStatus('Tenant', tenantId, 'SUSPENDED');
      try {
        expect(await create()).toBe(false);
      } finally {
        await setStatus('Tenant', tenantId, 'ACTIVE');
      }
      expect(await create()).toBe(true);
    });

    test('at most RESET_DAILY_CAP links per account per 24 hours', async () => {
      for (let i = 0; i < system.RESET_DAILY_CAP; i += 1) expect(await create()).toBe(true);
      expect(await create()).toBe(false);
      // An admin's link (dailyCap null) still goes out: strangers can't lock a user out this way.
      expect(await create({ dailyCap: null })).toBe(true);
    });

    test('a correct password outside login ends the failure window (clearLoginFailures)', async () => {
      await system.beginLoginAttempt({ userId, tenantId });
      await system.beginLoginAttempt({ userId, tenantId });
      const count = () =>
        withSystemContext('test:failures', () =>
          sql('SELECT FailedLoginCount AS n FROM dbo.[User] WHERE Id = :u', { u: userId }),
        ).then(([r]) => r.n);
      expect(await count()).toBeGreaterThanOrEqual(2);
      expect(await system.clearLoginFailures({ userId, tenantId })).toBe(1);
      expect(await count()).toBe(0);
    });
  });
});
