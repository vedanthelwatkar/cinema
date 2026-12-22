'use strict';
jest.mock('@cbp/db/system');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const system = require('@cbp/db/system');
const { open } = require('@cbp/common/secretBox');
const {
  makeApp,
  makeEnv,
  bearer,
  ADMIN_A,
  PLATFORM,
  tokens,
  SAME_ORIGIN,
  withPrincipal,
} = require('./helpers');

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
  system.completeLogin.mockResolvedValue({ tokenVersion: 3 });
  system.beginLoginAttempt.mockResolvedValue({ allowed: true, lockedNow: false, repeated: false });
  system.findPasswordResetUser.mockResolvedValue({ email: 'admin@a.test', tenantId: 10 });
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
    expect(claims).toMatchObject({ userId: 1, tenantId: 10, typ: 'staff', tokenVersion: 3 });
    const cookie = cookieOf(res);
    expect(cookie).toMatch(/^cbp_rt=[0-9a-f]{64};/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api\/admin\/auth/);
    expect(JSON.stringify(res.body)).not.toMatch(/PasswordHash|refresh/i);
    // A35: the success audit is written inside completeLogin's transaction.
    expect(system.completeLogin).toHaveBeenCalledWith(
      expect.objectContaining({ audit: expect.objectContaining({ requestId: expect.any(String) }) }),
    );
    expect(system.recordAuthAudit).not.toHaveBeenCalled();
    // A2.8: the family has an absolute end.
    expect(system.completeLogin.mock.calls[0][0].familyMaxAgeSeconds).toBe(90 * 86400);
  });

  test('A2.10: a hash made at another cost is upgraded in the login compare-and-set', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow({ PasswordHash: bcrypt.hashSync(PASSWORD, 5) }));
    const res = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(res.status).toBe(200);
    const { newPasswordHash } = system.completeLogin.mock.calls[0][0];
    expect(newPasswordHash).toMatch(/^\$2[aby]\$04\$/);
    expect(bcrypt.compareSync(PASSWORD, newPasswordHash)).toBe(true);
    system.findStaffForLogin.mockResolvedValue(userRow());
    await request(app).post('/api/admin/auth/login').send({ email: 'admin@a.test', password: PASSWORD });
    expect(system.completeLogin.mock.calls[1][0].newPasswordHash).toBeNull();
  });

  test('400: invalid body', async () => {
    const res = await request(app).post('/api/admin/auth/login').send({ email: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('401: unknown account and wrong password look identical, and both run bcrypt', async () => {
    const spy = jest.spyOn(require('@cbp/common/auth/hashPool'), 'compareOnPool');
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
    // A9 / A2.10: both count the attempt first, in the same kind of transaction.
    expect(system.beginLoginAttempt).toHaveBeenCalledWith({ userId: 1, tenantId: 10 });
    expect(system.beginLoginAttempt).toHaveBeenCalledWith({ userId: null, tenantId: null });
    expect(system.recordAuthAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'LOGIN_FAILED', tenantId: null }),
    );
  });

  test('401 while locked, even with the right password; no refresh token issued', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow());
    system.beginLoginAttempt.mockResolvedValue({ allowed: false, lockedNow: false, repeated: false });
    const res = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(res.status).toBe(401);
    expect(system.completeLogin).not.toHaveBeenCalled();
  });

  test('A2.2: the attempt that locks the account is audited, and a repeat lock is logged as an error', async () => {
    const { logger } = require('@cbp/common/logger');
    const error = jest.spyOn(logger, 'error');
    system.findStaffForLogin.mockResolvedValue(userRow());
    system.beginLoginAttempt.mockResolvedValue({ allowed: false, lockedNow: true, repeated: true });
    const res = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(res.status).toBe(401);
    expect(system.recordAuthAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ACCOUNT_LOCKED', details: { repeated: true } }),
    );
    expect(error).toHaveBeenCalledWith(
      'account locked again within 24 h',
      expect.objectContaining({ userId: 1 }),
    );
  });

  test('A2.2: after a few failures one IP must wait; another IP is not affected; the DB counter is untouched', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow());
    const from = (ip) =>
      request(app)
        .post('/api/admin/auth/login')
        .set('X-Forwarded-For', ip)
        .send({ email: 'admin@a.test', password: 'not the password' });
    for (let i = 0; i < 5; i += 1) expect((await from('10.0.0.1')).status).toBe(401);
    const calls = system.beginLoginAttempt.mock.calls.length;
    const throttled = await request(app)
      .post('/api/admin/auth/login')
      .set('X-Forwarded-For', '10.0.0.1')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(throttled.status).toBe(401); // even the right password waits
    expect(system.beginLoginAttempt.mock.calls.length).toBe(calls);
    expect(system.recordAuthAudit).toHaveBeenCalledWith(
      expect.objectContaining({ details: { reason: 'throttled' } }),
    );
    const other = await request(app)
      .post('/api/admin/auth/login')
      .set('X-Forwarded-For', '10.0.0.2')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(other.status).toBe(200);
  });

  test('a retry while throttled does not lengthen the wait (adversarial review)', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow());
    const from = (password) =>
      request(app)
        .post('/api/admin/auth/login')
        .set('X-Forwarded-For', '10.0.1.1')
        .send({ email: 'admin@a.test', password });
    for (let i = 0; i < 5; i += 1) expect((await from('not the password')).status).toBe(401);
    for (let i = 0; i < 3; i += 1) expect((await from(PASSWORD)).status).toBe(401); // throttled
    await new Promise((r) => setTimeout(r, 1100)); // the first delay is 1 s, still
    expect((await from(PASSWORD)).status).toBe(200);
  });

  test('F4: a burst of 60 parallel wrong logins from one IP does not lock the account', async () => {
    // The account-wide counter modelled in memory, as in system.beginLoginAttempt (threshold 50).
    let failures = 0;
    system.findStaffForLogin.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5)); // every request is past the gate before any answers
      return userRow();
    });
    system.beginLoginAttempt.mockImplementation(async () => {
      failures += 1;
      return failures > 50
        ? { allowed: false, lockedNow: failures === 51, repeated: false }
        : { allowed: true, lockedNow: false, repeated: false };
    });
    const burst = await Promise.all(
      Array.from({ length: 60 }, () =>
        request(app)
          .post('/api/admin/auth/login')
          .set('X-Forwarded-For', '10.0.3.1')
          .send({ email: 'admin@a.test', password: 'not the password' }),
      ),
    );
    expect(burst.every((r) => r.status === 401)).toBe(true);
    // At most the free attempts reached the account counter (the rest were throttled or over
    // the in-flight cap), far below the lock.
    expect(failures).toBeLessThanOrEqual(5);
    const real = await request(app)
      .post('/api/admin/auth/login')
      .set('X-Forwarded-For', '10.0.3.2')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(real.status).toBe(200);
  });

  test('F4: at most 4 logins at once per account and IP; the rest look like any refusal', async () => {
    let running = 0;
    let peak = 0;
    system.findStaffForLogin.mockImplementation(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 20));
      running -= 1;
      return userRow();
    });
    const res = await Promise.all(
      Array.from({ length: 4 + 3 }, () =>
        request(app)
          .post('/api/admin/auth/login')
          .set('X-Forwarded-For', '10.0.4.1')
          .send({ email: 'admin@a.test', password: PASSWORD }),
      ),
    );
    // Those over the cap never reach the account (no DB attempt) and get the same 401.
    expect(system.beginLoginAttempt.mock.calls.length).toBeLessThanOrEqual(4);
    expect(res.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1);
    for (const r of res.filter((x) => x.status !== 200))
      expect([r.status, r.body.error.code]).toEqual([401, 'UNAUTHENTICATED']);
    // After they finish, the slots are free again: the right password logs in.
    const again = await request(app)
      .post('/api/admin/auth/login')
      .set('X-Forwarded-For', '10.0.4.1')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(again.status).toBe(200);
  });

  test('a busy hash pool still costs the IP a throttle failure (adversarial review)', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow());
    const pool = require('@cbp/common/auth/hashPool');
    const busy = jest.spyOn(pool, 'compareOnPool').mockRejectedValue(new Error('pool full'));
    const from = () =>
      request(app)
        .post('/api/admin/auth/login')
        .set('X-Forwarded-For', '10.0.2.1')
        .send({ email: 'admin@a.test', password: PASSWORD });
    for (let i = 0; i < 5; i += 1) expect((await from()).status).toBe(500);
    busy.mockRestore();
    const counted = system.beginLoginAttempt.mock.calls.length;
    expect((await from()).status).toBe(401); // throttled: the busy attempts counted
    expect(system.beginLoginAttempt.mock.calls.length).toBe(counted);
  });

  test('session only via the compare-and-set on the verified hash; losing it (reset/lock in between) → 401', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow());
    system.completeLogin.mockResolvedValue(null);
    const res = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(res.status).toBe(401);
    expect(system.completeLogin).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 1, passwordHashRead: hash }),
    );
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  test('inactive user / suspended tenant: same 401 as a wrong password (no password oracle), reason audited', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow({ TenantStatus: 'SUSPENDED' }));
    const right = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@a.test', password: PASSWORD });
    const wrong = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@a.test', password: 'not the password' });
    expect(right.status).toBe(401);
    expect(right.body.error.code).toBe(wrong.body.error.code);
    expect(right.body.error.message).toBe(wrong.body.error.message);
    expect(system.recordAuthAudit).toHaveBeenCalledWith(
      expect.objectContaining({ details: { reason: 'inactive' } }),
    );
  });

  test('A71: an INACTIVE user with the right password gets the wrong-password 401, no session', async () => {
    system.findStaffForLogin.mockResolvedValue(userRow({ Status: 'INACTIVE' }));
    const res = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: 'admin@a.test', password: PASSWORD });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(system.recordAuthAudit).toHaveBeenCalledWith(
      expect.objectContaining({ details: { reason: 'inactive' } }),
    );
  });

  test('401 for "<stored 72-byte password>+suffix" (bcrypt would truncate)', async () => {
    const long = 'x'.repeat(30) + 'correct horse battery staple and more words!!';
    const exact = long.slice(0, 72);
    system.findStaffForLogin.mockResolvedValue(userRow({ PasswordHash: bcrypt.hashSync(exact, 4) }));
    expect(
      (await request(app).post('/api/admin/auth/login').send({ email: 'admin@a.test', password: exact }))
        .status,
    ).toBe(200);
    expect(
      (await request(app).post('/api/admin/auth/login').send({ email: 'admin@a.test', password: long }))
        .status,
    ).toBe(401);
  });

  test('400 for a non-ASCII (homoglyph) email', async () => {
    const res = await request(app)
      .post('/api/admin/auth/login')
      .send({ email: '\u0430dmin@a.test', password: PASSWORD });
    expect(res.status).toBe(400);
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
    system.rotateRefreshToken.mockResolvedValue({ id: 6, tokenVersion: 2 });
    const res = await request(app)
      .post('/api/admin/auth/refresh')
      .set(SAME_ORIGIN)
      .set('Cookie', `cbp_rt=${RT}`);
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBeTruthy();
    const newCookie = cookieOf(res);
    expect(newCookie).toMatch(/^cbp_rt=[0-9a-f]{64};/);
    expect(newCookie).not.toContain(RT);
    expect(system.rotateRefreshToken).toHaveBeenCalledWith(
      expect.objectContaining({
        oldId: 5,
        familyId: 'fam',
        tenantId: 10,
        userId: 1,
        familyMaxAgeSeconds: 90 * 86400,
      }),
    );
    expect(tokens.verifyAccess(res.body.accessToken, 'staff').tokenVersion).toBe(2);
  });

  test('401 without a cookie', async () => {
    const res = await request(app).post('/api/admin/auth/refresh').set(SAME_ORIGIN);
    expect(res.status).toBe(401);
  });

  test('reusing a rotated token revokes the whole family and is audited', async () => {
    system.findRefreshToken.mockResolvedValue({ ...live, IsRevoked: 1, RevokedReason: 'ROTATED' });
    const res = await request(app)
      .post('/api/admin/auth/refresh')
      .set(SAME_ORIGIN)
      .set('Cookie', `cbp_rt=${RT}`);
    expect(res.status).toBe(401);
    // The family dies with the user's access tokens; audited in the same transaction (A6, A35).
    expect(system.revokeRefreshFamily).toHaveBeenCalledWith({
      familyId: 'fam',
      tenantId: 10,
      userId: 1,
      reason: 'REUSE',
      audit: expect.objectContaining({ action: 'REFRESH_REUSE_DETECTED' }),
    });
    expect(cookieOf(res)).toMatch(/^cbp_rt=;/);
  });

  test('losing the rotation race to another use of the token is reuse and audited', async () => {
    system.findRefreshToken.mockResolvedValue(live);
    system.rotateRefreshToken.mockResolvedValue({ failed: 'REUSE' });
    const res = await request(app)
      .post('/api/admin/auth/refresh')
      .set(SAME_ORIGIN)
      .set('Cookie', `cbp_rt=${RT}`);
    expect(res.status).toBe(401);
    // The family dies with the user's access tokens; audited in the same transaction (A6, A35).
    expect(system.revokeRefreshFamily).toHaveBeenCalledWith({
      familyId: 'fam',
      tenantId: 10,
      userId: 1,
      reason: 'REUSE',
      audit: expect.objectContaining({ action: 'REFRESH_REUSE_DETECTED' }),
    });
  });

  test('D87: a token rotated seconds ago (lost answer, two tabs) refreshes again; no family revoke', async () => {
    system.findRefreshToken.mockResolvedValue({
      ...live,
      IsRevoked: 1,
      IsJustRotated: 1,
      RevokedReason: 'ROTATED',
    });
    system.rotateRefreshToken.mockResolvedValue({ id: 7, tokenVersion: 2 });
    const res = await request(app)
      .post('/api/admin/auth/refresh')
      .set(SAME_ORIGIN)
      .set('Cookie', `cbp_rt=${RT}`);
    expect(res.status).toBe(200);
    expect(system.findRefreshToken).toHaveBeenLastCalledWith(expect.any(String), 30);
    expect(system.rotateRefreshToken).toHaveBeenLastCalledWith(
      expect.objectContaining({ oldId: 5, reuseGraceSeconds: 30 }),
    );
    expect(system.revokeRefreshFamily).not.toHaveBeenCalled();
  });

  test('D87: a 5xx keeps the cookie, so the session survives a short outage', async () => {
    system.findRefreshToken.mockRejectedValue(new Error('database away'));
    const res = await request(app)
      .post('/api/admin/auth/refresh')
      .set(SAME_ORIGIN)
      .set('Cookie', `cbp_rt=${RT}`);
    expect(res.status).toBe(500);
    expect(cookieOf(res)).toBe('');
  });

  test('A15: deactivated or logged out meanwhile is not theft: no family revoke', async () => {
    system.findRefreshToken.mockResolvedValue(live);
    system.rotateRefreshToken.mockResolvedValueOnce({ failed: 'INACTIVE' });
    const inactive = await request(app)
      .post('/api/admin/auth/refresh')
      .set(SAME_ORIGIN)
      .set('Cookie', `cbp_rt=${RT}`);
    expect(inactive.status).toBe(403);
    expect(inactive.body.error.code).toBe('ACCOUNT_INACTIVE');
    system.rotateRefreshToken.mockResolvedValueOnce({ failed: 'GONE' });
    const gone = await request(app)
      .post('/api/admin/auth/refresh')
      .set(SAME_ORIGIN)
      .set('Cookie', `cbp_rt=${RT}`);
    expect(gone.status).toBe(401);
    expect(system.revokeRefreshFamily).not.toHaveBeenCalled();
  });

  test('401 for an expired token; 403 for a deactivated user', async () => {
    system.findRefreshToken.mockResolvedValueOnce({ ...live, IsExpired: 1 });
    expect(
      (await request(app).post('/api/admin/auth/refresh').set(SAME_ORIGIN).set('Cookie', `cbp_rt=${RT}`))
        .status,
    ).toBe(401);
    system.findRefreshToken.mockResolvedValueOnce({ ...live, UserStatus: 'INACTIVE' });
    expect(
      (await request(app).post('/api/admin/auth/refresh').set(SAME_ORIGIN).set('Cookie', `cbp_rt=${RT}`))
        .status,
    ).toBe(403); // A71: a suspended tenant's staff cannot refresh either, and nothing is rotated.
    system.findRefreshToken.mockResolvedValueOnce({ ...live, TenantStatus: 'SUSPENDED' });
    const suspended = await request(app)
      .post('/api/admin/auth/refresh')
      .set(SAME_ORIGIN)
      .set('Cookie', `cbp_rt=${RT}`);
    expect(suspended.status).toBe(403);
    expect(suspended.body.error.code).toBe('ACCOUNT_INACTIVE');
    expect(system.rotateRefreshToken).not.toHaveBeenCalled();
  });

  test('logout spam does not use up the refresh budget (separate limiters)', async () => {
    const limited = makeApp(makeEnv(), { logout: { limit: 1 } });
    system.revokeRefreshToken.mockResolvedValue(0);
    await request(limited).post('/api/admin/auth/logout').set(SAME_ORIGIN);
    expect((await request(limited).post('/api/admin/auth/logout').set(SAME_ORIGIN)).status).toBe(429);
    system.findRefreshToken.mockResolvedValue(live);
    system.rotateRefreshToken.mockResolvedValue({ id: 6, tokenVersion: 0 });
    expect(
      (await request(limited).post('/api/admin/auth/refresh').set(SAME_ORIGIN).set('Cookie', `cbp_rt=${RT}`))
        .status,
    ).toBe(200);
  });
});

describe('A7: refresh and logout refuse cross-site form posts', () => {
  test.each([
    ['no Origin', { 'Content-Type': 'application/json' }],
    ['another origin', { Origin: 'https://evil.example.test', 'Content-Type': 'application/json' }],
    ['a form post', { Origin: SAME_ORIGIN.Origin, 'Content-Type': 'application/x-www-form-urlencoded' }],
    ['text/plain', { Origin: SAME_ORIGIN.Origin, 'Content-Type': 'text/plain' }],
  ])('%s → 403, nothing touched', async (_label, headers) => {
    for (const route of ['refresh', 'logout']) {
      const res = await request(app)
        .post(`/api/admin/auth/${route}`)
        .set(headers)
        .set('Cookie', `cbp_rt=${RT}`);
      expect(res.status).toBe(403);
    }
    expect(system.rotateRefreshToken).not.toHaveBeenCalled();
    expect(system.revokeRefreshToken).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/auth/logout', () => {
  test('204, revokes the cookie token and clears the cookie', async () => {
    system.revokeRefreshToken.mockResolvedValue(1);
    const res = await request(app)
      .post('/api/admin/auth/logout')
      .set(SAME_ORIGIN)
      .set('Cookie', `cbp_rt=${RT}`);
    expect(res.status).toBe(204);
    expect(system.revokeRefreshToken).toHaveBeenCalledWith(
      expect.stringMatching(/^[0-9a-f]{64}$/),
      'LOGOUT',
      expect.objectContaining({ action: 'LOGOUT' }), // A35: logout is audited
    );
    expect(system.revokeRefreshToken.mock.calls[0][0]).not.toBe(RT); // stored hashed
    expect(cookieOf(res)).toMatch(/^cbp_rt=;/);
  });
});

describe('POST /api/admin/auth/logout without a cookie (A71)', () => {
  test('204 and a cleared cookie; nothing to revoke', async () => {
    const res = await request(app).post('/api/admin/auth/logout').set(SAME_ORIGIN);
    expect(res.status).toBe(204);
    expect(system.revokeRefreshToken).not.toHaveBeenCalled();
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
    system.createPasswordReset.mockResolvedValue(true);
    const known = await request(app).post('/api/admin/auth/forgot-password').send({ email: 'admin@a.test' });
    await new Promise((r) => setImmediate(r)); // account work runs after the response
    expect(unknown.status).toBe(202);
    expect(known.status).toBe(202);
    expect(unknown.body).toEqual(known.body);
    expect(system.createPasswordReset).toHaveBeenCalledTimes(1);
    const arg = system.createPasswordReset.mock.calls[0][0];
    expect(arg).toMatchObject({ userId: 1, tenantId: 10, ttlMinutes: 30, to: 'admin@a.test' });
    const payload = JSON.parse(arg.payloadJson); // no key in this env: plain
    expect(payload.resetUrl).toMatch(/\/reset-password\?token=[0-9a-f]{64}$/);
    expect(payload.resetUrl).not.toContain(arg.tokenHash); // only the hash is stored
  });

  test('A10: with an encryption key the queued link is sealed (AES-256-GCM)', async () => {
    const KEY = 'ef'.repeat(32);
    const sealedApp = makeApp(makeEnv({ CREDENTIALS_ENCRYPTION_KEY: KEY }));
    system.findUserForPasswordReset.mockResolvedValue({
      Id: 1,
      TenantId: 10,
      Email: 'admin@a.test',
      Name: 'A',
      Status: 'ACTIVE',
      TenantStatus: 'ACTIVE',
    });
    system.createPasswordReset.mockResolvedValue(true);
    await request(sealedApp).post('/api/admin/auth/forgot-password').send({ email: 'admin@a.test' });
    await new Promise((r) => setImmediate(r));
    const { payloadJson } = system.createPasswordReset.mock.calls[0][0];
    expect(payloadJson).toMatch(/^gcm1:/);
    expect(payloadJson).not.toMatch(/token|reset-password/);
    expect(JSON.parse(open(payloadJson, KEY)).resetUrl).toMatch(/token=[0-9a-f]{64}$/);
  });

  test('forgot-password answers before the account lookup finishes (no timing oracle)', async () => {
    let release;
    system.findUserForPasswordReset.mockReturnValueOnce(new Promise((r) => (release = r)));
    const res = await request(app).post('/api/admin/auth/forgot-password').send({ email: 'admin@a.test' });
    expect(res.status).toBe(202);
    expect(system.createPasswordReset).not.toHaveBeenCalled();
    release(null);
  });

  test.each([
    ['common', 'password123', 'x@a.test'],
    ['blank-looking', ' '.repeat(12), 'x@a.test'],
    ['control characters', 'abc\u0000defghijkl', 'x@a.test'],
    ['equal to the account email', 'Admin@Acme-long.test', 'admin@acme-long.test'],
  ])('reset: 400 policy (%s); token not consumed', async (_n, newPassword, email) => {
    system.findPasswordResetUser.mockResolvedValue({ email });
    const res = await request(app).post('/api/admin/auth/reset-password').send({ token: RT, newPassword });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].type).toBe('password.policy');
    expect(system.consumePasswordReset).not.toHaveBeenCalled();
  });

  test('reset: 400 INVALID_RESET_TOKEN for a used/expired token (lookup or consume)', async () => {
    system.findPasswordResetUser.mockResolvedValueOnce(null);
    const early = await request(app)
      .post('/api/admin/auth/reset-password')
      .send({ token: RT, newPassword: 'a much longer passphrase' });
    expect(early.body.error.code).toBe('INVALID_RESET_TOKEN');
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
    const { newPasswordHash, tokenHash, tenantId } = system.consumePasswordReset.mock.calls[0][0];
    expect(tenantId).toBe(10); // consumed in the token's tenant transaction (D13)
    expect(newPasswordHash).toMatch(/^\$2[aby]\$/);
    expect(tokenHash).not.toBe(RT);
    // A35: audited inside the consuming transaction.
    expect(system.consumePasswordReset.mock.calls[0][0].audit).toEqual(
      expect.objectContaining({ requestId: expect.any(String) }),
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
    expect(res.body.tenantWide).toBe(true);
  });

  test('F10: staff limited to some cinemas are not tenant-wide', async () => {
    await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
      const res = await request(app).get('/api/admin/auth/me').set('Authorization', bearer(ADMIN_A));
      expect(res.body.tenantWide).toBe(false);
    });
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
    const t = tokens.signAccess({
      userId: 1,
      tenantId: 20,
      typ: 'staff',
      aud: 'staff',
      tokenVersion: 0,
    }).token;
    expect((await request(app).get('/api/admin/auth/me').set('Authorization', `Bearer ${t}`)).status).toBe(
      401,
    );
  });

  test('a customer-audience token cannot call staff routes (A2.3: its own key pair)', async () => {
    const { generateKeyPairSync } = require('node:crypto');
    const { createTokenService } = require('@cbp/common/auth/tokens');
    const cust = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const booking = createTokenService({
      audiences: { customer: { privateKey: cust.privateKey, publicKey: cust.publicKey } },
      issuer: 'cbp',
      accessTtlSeconds: 900,
    });
    const t = booking.signAccess({
      userId: 1,
      tenantId: 10,
      typ: 'customer',
      aud: 'customer',
      tokenVersion: 0,
    }).token;
    expect((await request(app).get('/api/admin/auth/me').set('Authorization', `Bearer ${t}`)).status).toBe(
      401,
    );
  });
});
