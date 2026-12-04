'use strict';
jest.mock('@cbp/db/system');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const system = require('@cbp/db/system');
const { makeApp, makeEnv, bearer, ADMIN_A, PLATFORM, tokens } = require('./helpers');

const PASSWORD = 'correct horse battery';
const hash = bcrypt.hashSync(PASSWORD, 4);
const userRow = (over = {}) => ({
  Id: 1,
  TenantId: 10,
  Email: 'admin@a.test',
  Name: 'Admin A',
  PasswordHash: hash,
  Status: 'ACTIVE',
  IsPlatformAdmin: false,
  IsLocked: 0,
  TenantStatus: 'ACTIVE',
  ...over,
});
const RT = 'a'.repeat(64);
const cookieOf = (res) => (res.headers['set-cookie'] || []).find((c) => c.startsWith('cbp_rt=')) || '';

let app;
beforeEach(() => {
  app = makeApp();
  system.recordAuthAudit.mockResolvedValue();
  system.recordLoginSuccess.mockResolvedValue(true);
  system.recordLoginFailure.mockResolvedValue({ locked: false });
  system.insertRefreshToken.mockResolvedValue(1);
});

describe('POST /api/admin/auth/login', () => {
  test('200: access token + httpOnly/Secure/SameSite=Strict refresh cookie scoped to the auth path', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow());
    const res = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'Admin@A.test ', password: PASSWORD });
    expect(res.status).toBe(200);
    expect(system.findStaffForLogin).toHaveBeenCalledWith('admin@a.test');
    expect(res.body).toMatchObject({
      tokenType: 'Bearer',
      expiresIn: 900,
      user: { id: 1, tenantId: 10, isPlatformAdmin: false },
    });
    const claims = tokens.verifyAccess(res.body.accessToken, 'staff');
    expect(claims).toMatchObject({ userId: 1, tenantId: 10, typ: 'staff' });
    const cookie = cookieOf(res);
    expect(cookie).toMatch(/^cbp_rt=[0-9a-f]{64};/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api\/admin\/auth/);
    expect(JSON.stringify(res.body)).not.toMatch(/PasswordHash|refresh/i);
    expect(system.recordAuthAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'LOGIN_SUCCEEDED', tenantId: 10, userId: 1 }),
    );
  });

  test('400: invalid body', async () => {
    const res = await request(app).post('/api/admin/auth/login').send({ email: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('401: unknown account and wrong password look identical, and both run bcrypt', async () => {
    const spy = jest.spyOn(bcrypt, 'compare');
    system.findStaffForLogin.mockResolvedValueOnce(null);
    const unknown = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'x@a.test', password: 'whatever12' });
    system.findStaffForLogin.mockResolvedValueOnce(userRow());
    const wrong = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@a.test', password: 'whatever12' });
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    const strip = (b) => ({ ...b.error, requestId: undefined });
    expect(strip(unknown.body)).toEqual(strip(wrong.body));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(system.recordLoginFailure).toHaveBeenCalledWith(1);
    expect(system.recordAuthAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'LOGIN_FAILED', tenantId: null }),
    );
  });

  test('401 while locked, even with the right password; no refresh token issued', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow({ IsLocked: 1 }));
    const res = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(res.status).toBe(401);
    expect(system.insertRefreshToken).not.toHaveBeenCalled();
  });

  test('401 when a concurrent lock wins the conditional success update', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow());
    system.recordLoginSuccess.mockResolvedValue(false);
    const res = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(res.status).toBe(401);
  });

  test('403 ACCOUNT_INACTIVE for an inactive user or suspended tenant (after the password check)', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow({ TenantStatus: 'SUSPENDED' }));
    const res = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_INACTIVE');
  });

  test('429 after the per-IP login limit', async () => {
    const limited = makeApp(makeEnv(), { login: { limit: 2 } });
    system.findStaffForLogin.mockResolvedValue(null);
    const send = () =>
      request(limited).post('/api/admin/auth/login').send({ email: 'x@a.test', password: 'x' });
    await send();
    await send();
    const res = await send();
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });
});

describe('POST /api/admin/auth/refresh', () => {
  const live = {
    Id: 5,
    TenantId: 10,
    UserId: 1,
    FamilyId: 'fam',
    RevokedReason: null,
    IsRevoked: 0,
    IsExpired: 0,
    UserStatus: 'ACTIVE',
    IsPlatformAdmin: false,
    TenantStatus: 'ACTIVE',
  };

  test('200: rotates (new cookie, compare-and-set on the old token)', async () => {
    system.findRefreshToken.mockResolvedValue(live);
    system.rotateRefreshToken.mockResolvedValue(6);
    const res = await request(app).post('/api/admin/auth/refresh').set('Cookie', `cbp_rt=${RT}`);
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBeTruthy();
    const newCookie = cookieOf(res);
    expect(newCookie).toMatch(/^cbp_rt=[0-9a-f]{64};/);
    expect(newCookie).not.toContain(RT);
    expect(system.rotateRefreshToken).toHaveBeenCalledWith(
      expect.objectContaining({ oldId: 5, familyId: 'fam', tenantId: 10, userId: 1 }),
    );
  });

  test('401 without a cookie', async () => {
    const res = await request(app).post('/api/admin/auth/refresh');
    expect(res.status).toBe(401);
  });

  test('reusing a rotated token revokes the whole family and is audited', async () => {
    system.findRefreshToken.mockResolvedValue({ ...live, IsRevoked: 1, RevokedReason: 'ROTATED' });
    const res = await request(app).post('/api/admin/auth/refresh').set('Cookie', `cbp_rt=${RT}`);
    expect(res.status).toBe(401);
    expect(system.revokeRefreshFamily).toHaveBeenCalledWith('fam', 'REUSE');
    expect(system.recordAuthAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'REFRESH_REUSE_DETECTED' }),
    );
    expect(cookieOf(res)).toMatch(/^cbp_rt=;/);
  });

  test('losing the rotation race is treated as reuse', async () => {
    system.findRefreshToken.mockResolvedValue(live);
    system.rotateRefreshToken.mockResolvedValue(null);
    const res = await request(app).post('/api/admin/auth/refresh').set('Cookie', `cbp_rt=${RT}`);
    expect(res.status).toBe(401);
    expect(system.revokeRefreshFamily).toHaveBeenCalledWith('fam', 'REUSE');
  });

  test('401 for an expired token; 403 for a deactivated user', async () => {
    system.findRefreshToken.mockResolvedValueOnce({ ...live, IsExpired: 1 });
    expect((await request(app).post('/api/admin/auth/refresh').set('Cookie', `cbp_rt=${RT}`)).status).toBe(
      401,
    );
    system.findRefreshToken.mockResolvedValueOnce({ ...live, UserStatus: 'INACTIVE' });
    expect((await request(app).post('/api/admin/auth/refresh').set('Cookie', `cbp_rt=${RT}`)).status).toBe(
      403,
    );
  });
});

describe('POST /api/admin/auth/logout', () => {
  test('204, revokes the cookie token and clears the cookie', async () => {
    system.revokeRefreshToken.mockResolvedValue(1);
    const res = await request(app).post('/api/admin/auth/logout').set('Cookie', `cbp_rt=${RT}`);
    expect(res.status).toBe(204);
    expect(system.revokeRefreshToken).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{64}$/), 'LOGOUT');
    expect(system.revokeRefreshToken.mock.calls[0][0]).not.toBe(RT); // stored hashed
    expect(cookieOf(res)).toMatch(/^cbp_rt=;/);
  });
});

describe('forgot / reset password', () => {
  test('202 with the same body whether or not the account exists; only a real account queues an email', async () => {
    system.findUserForPasswordReset.mockResolvedValueOnce(null);
    const unknown = await request(app)
      .post('/api/admin/auth/forgot-password')
      .send({ email: 'nobody@a.test' });
    system.findUserForPasswordReset.mockResolvedValueOnce({
      Id: 1,
      TenantId: 10,
      Email: 'admin@a.test',
      Name: 'A',
      Status: 'ACTIVE',
      TenantStatus: 'ACTIVE',
    });
    system.createPasswordReset.mockResolvedValue();
    const known = await request(app).post('/api/admin/auth/forgot-password').send({ email: 'admin@a.test' });
    expect(unknown.status).toBe(202);
    expect(known.status).toBe(202);
    expect(unknown.body).toEqual(known.body);
    expect(system.createPasswordReset).toHaveBeenCalledTimes(1);
    const arg = system.createPasswordReset.mock.calls[0][0];
    expect(arg).toMatchObject({ userId: 1, tenantId: 10, ttlMinutes: 30, to: 'admin@a.test' });
    expect(arg.payload.resetUrl).toMatch(/\/reset-password\?token=[0-9a-f]{64}$/);
    expect(arg.payload.resetUrl).not.toContain(arg.tokenHash); // only the hash is stored
  });

  test('reset: 400 for a common or short password (policy) before touching the token', async () => {
    const res = await request(app)
      .post('/api/admin/auth/reset-password')
      .send({ token: RT, newPassword: 'password123' });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].type).toBe('password.policy');
    expect(system.consumePasswordReset).not.toHaveBeenCalled();
  });

  test('reset: 400 INVALID_RESET_TOKEN for a used/expired token', async () => {
    system.consumePasswordReset.mockResolvedValue(null);
    const res = await request(app)
      .post('/api/admin/auth/reset-password')
      .send({ token: RT, newPassword: 'a much longer passphrase' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_RESET_TOKEN');
  });

  test('reset: 200, stores a bcrypt hash and audits', async () => {
    system.consumePasswordReset.mockResolvedValue({ userId: 1, tenantId: 10 });
    const res = await request(app)
      .post('/api/admin/auth/reset-password')
      .send({ token: RT, newPassword: 'a much longer passphrase' });
    expect(res.status).toBe(200);
    const { newPasswordHash, tokenHash } = system.consumePasswordReset.mock.calls[0][0];
    expect(newPasswordHash).toMatch(/^\$2[aby]\$/);
    expect(tokenHash).not.toBe(RT);
    expect(system.recordAuthAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'PASSWORD_RESET' }),
    );
  });

  test('reset: 400 for a malformed token', async () => {
    const res = await request(app)
      .post('/api/admin/auth/reset-password')
      .send({ token: '../../x', newPassword: 'a much longer passphrase' });
    expect(res.status).toBe(400);
  });
});

describe('GET /api/admin/auth/me', () => {
  test('200 with roles and permissions', async () => {
    const res = await request(app).get('/api/admin/auth/me').set('Authorization', bearer(ADMIN_A));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 1, tenantId: 10, isPlatformAdmin: false, roles: ['tenant_admin'] });
    expect(res.body.permissions.Settings).toEqual(['delete', 'edit', 'read']);
  });

  test('platform admin: tenantId null, no tenant permissions', async () => {
    const res = await request(app).get('/api/admin/auth/me').set('Authorization', bearer(PLATFORM));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ tenantId: null, isPlatformAdmin: true, permissions: {} });
  });

  test('401 without a token, with a forged token, or with an alg=none token', async () => {
    expect((await request(app).get('/api/admin/auth/me')).status).toBe(401);
    const forged = require('jsonwebtoken').sign({ typ: 'staff', tid: 10 }, 'secret', {
      subject: '1',
      audience: 'staff',
      issuer: 'cbp',
    });
    expect(
      (await request(app).get('/api/admin/auth/me').set('Authorization', `Bearer ${forged}`)).status,
    ).toBe(401);
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"1","typ":"staff","tid":10,"aud":"staff","iss":"cbp"}').toString('base64url')}.x`;
    expect((await request(app).get('/api/admin/auth/me').set('Authorization', `Bearer ${none}`)).status).toBe(
      401,
    );
  });

  test('a token whose tid does not match the user is rejected (tenant comes from the DB, not the token alone)', async () => {
    const t = tokens.signAccess({ userId: 1, tenantId: 20, typ: 'staff', aud: 'staff' }).token;
    expect((await request(app).get('/api/admin/auth/me').set('Authorization', `Bearer ${t}`)).status).toBe(
      401,
    );
  });

  test('a customer-audience token cannot call staff routes', async () => {
    const t = tokens.signAccess({ userId: 1, tenantId: 10, typ: 'customer', aud: 'customer' }).token;
    expect((await request(app).get('/api/admin/auth/me').set('Authorization', `Bearer ${t}`)).status).toBe(
      401,
    );
  });
});
