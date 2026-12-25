'use strict';
// Users and roles (S1/S2) through the real app over the fake DB: grant rules, self-protection,
// cinema scope, last tenant admin, passwords set by an admin, tenant B → 404, query counts.
// The race on "last active admin" against SQL Server is in users.int.test.js.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb(
    {
      User: { UQ_User_Email: ['Email'] },
      Role: { UQ_Role_TenantId_Name: ['TenantId', 'Name'] },
      RolePermission: {},
      UserRole: { UQ_UserRole_TenantId_UserId_RoleId: ['TenantId', 'UserId', 'RoleId'] },
      UserCinema: { UQ_UserCinema_TenantId_UserId_CinemaId: ['TenantId', 'UserId', 'CinemaId'] },
      Cinema: {},
      RefreshToken: {},
    },
    { assoc: { User: { userRoles: ['UserRole', 'UserId'], userCinemas: ['UserCinema', 'UserId'] } } },
  ),
);
jest.mock('@cbp/db/system', () => ({
  findStaffForLogin: jest.fn(async () => null),
  beginLoginAttempt: jest.fn(async () => ({ allowed: true, lockedNow: false, repeated: false })),
  clearLoginFailures: jest.fn(async () => 1),
  recordAuthAudit: jest.fn(async () => {}),
}));
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const bcrypt = require('bcryptjs');
const db = require('@cbp/db');
const system = require('@cbp/db/system');
const { audit } = require('@cbp/common/audit');
const { MODULES } = require('@cbp/common/constants');
const {
  makeApp,
  makeEnv,
  bearer,
  refused,
  ADMIN_A,
  BOX_A,
  ADMIN_B,
  MGR_A,
  SITE_A,
  HR_A,
  withPrincipal,
} = require('./helpers');

const U = '/api/admin/users';
const R = '/api/admin/roles';
const M = db.__models;
const as = (p, req) => req.set('Authorization', bearer(p));
let rv = 1;
const seed = (r) => {
  const b = Buffer.alloc(8);
  b.writeUInt32BE(1000 + rv++, 4);
  return {
    IsActive: true,
    EditVersion: 0,
    RowVersion: b,
    CreatedAtUtc: new Date(),
    UpdatedAtUtc: new Date(),
    ...r,
  };
};
const ALL = Object.values(MODULES);

function role(Id, TenantId, Name, IsSystem, perms) {
  M.Role.rows.push(seed({ Id, TenantId, Name, IsSystem }));
  for (const [Module, actions] of Object.entries(perms))
    M.RolePermission.rows.push({
      Id: M.RolePermission.rows.length + 1,
      TenantId,
      RoleId: Id,
      Module,
      CanRead: actions.includes('read'),
      CanCreate: actions.includes('create'),
      CanEdit: actions.includes('edit'),
      CanDelete: actions.includes('delete'),
    });
}
function user(Id, TenantId, Email, { roles = [], cinemas = [], Status = 'ACTIVE' } = {}) {
  M.User.rows.push(seed({ Id, TenantId, Email, Name: Email.split('@')[0], Status, IsPlatformAdmin: false }));
  for (const RoleId of roles)
    M.UserRole.rows.push({ Id: M.UserRole.rows.length + 1, TenantId, UserId: Id, RoleId });
  for (const CinemaId of cinemas)
    M.UserCinema.rows.push({ Id: M.UserCinema.rows.length + 1, TenantId, UserId: Id, CinemaId });
}

let app;
const { ADMIN_REMAINS_SQL } = require('../src/services/users.service');
const sqlSeen = [];

beforeEach(() => {
  for (const mdl of Object.values(M)) mdl.rows.length = 0;
  sqlSeen.length = 0;
  // A53: the raw TOP 1 "an active tenant admin remains" check, over the fake tables.
  db.__setSql((sql, { replacements: p }, models) => {
    sqlSeen.push(sql);
    if (sql !== ADMIN_REMAINS_SQL) throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
    const hit = models.UserRole.rows.find(
      (ur) =>
        ur.TenantId === p.tenantId &&
        ur.RoleId === p.roleId &&
        models.User.rows.some(
          (u) => u.TenantId === ur.TenantId && u.Id === ur.UserId && u.Status === 'ACTIVE',
        ),
    );
    return hit ? [{ Id: hit.UserId }] : [];
  });
  system.recordAuthAudit.mockClear();
  system.beginLoginAttempt.mockClear();
  system.clearLoginFailures.mockClear();
  system.beginLoginAttempt.mockResolvedValue({ allowed: true, lockedNow: false, repeated: false });
  audit.mockClear();
  const all = Object.fromEntries(ALL.map((m) => [m, ['create', 'delete', 'edit', 'read']]));
  role(1, 10, 'tenant_admin', true, all);
  role(2, 10, 'cinema_manager', true, { Users: ['read'], Cinemas: ['create', 'edit', 'read'] });
  role(3, 10, 'report_viewer', true, { Dashboard: ['read'], Reports: ['read'] });
  role(4, 10, 'box_office', true, { Bookings: ['create', 'edit', 'read'], Dashboard: ['read'] });
  role(5, 10, 'site_admin', false, { Users: ['create', 'edit', 'read'], Screens: ['read'] });
  role(6, 20, 'tenant_admin', true, all);
  role(7, 10, 'usher', false, { Bookings: ['read'] });
  M.Cinema.rows.push(
    seed({ Id: 100, TenantId: 10, Name: 'Andheri' }),
    seed({ Id: 200, TenantId: 10, Name: 'Pune' }),
    seed({ Id: 300, TenantId: 20, Name: 'Other' }),
  );
  user(1, 10, 'admin@a.test', { roles: [1] });
  user(6, 10, 'site-admin@a.test', { roles: [5], cinemas: [100] });
  user(7, 10, 'ravi@a.test', { roles: [4], cinemas: [100] });
  user(8, 10, 'pune@a.test', { roles: [4], cinemas: [200] });
  user(9, 10, 'second-admin@a.test', { roles: [1] });
  user(4, 20, 'admin@b.test', { roles: [6] });
  app = makeApp();
});

const get = (p, id) => as(p, request(app).get(`${U}/${id}`));
const put = (p, id, tab, body) => as(p, request(app).put(`${U}/${id}/${tab}`)).send(body);

describe('users: reads', () => {
  test('list: tenant users only, filters, search; restricted staff see users of their cinemas', async () => {
    const all = await as(ADMIN_A, request(app).get(U));
    expect(all.status).toBe(200);
    expect(all.body.items.map((u) => u.id).sort()).toEqual([1, 6, 7, 8, 9]);
    expect(all.body.items.find((u) => u.id === 7).roles).toEqual([
      { id: 4, name: 'box_office', isSystem: true },
    ]);
    const byRole = await as(ADMIN_A, request(app).get(U).query({ roleId: 1 }));
    expect(byRole.body.items.map((u) => u.id).sort()).toEqual([1, 9]);
    const byCinema = await as(ADMIN_A, request(app).get(U).query({ cinemaId: 200 }));
    expect(byCinema.body.items.map((u) => u.id)).toEqual([8]);
    const q = await as(ADMIN_A, request(app).get(U).query({ q: 'ravi' }));
    expect(q.body.items.map((u) => u.id)).toEqual([7]);
    const site = await as(SITE_A, request(app).get(U));
    expect(site.body.items.map((u) => u.id).sort()).toEqual([6, 7]);
    const siteOther = await as(SITE_A, request(app).get(U).query({ cinemaId: 200 }));
    expect(siteOther.body.items).toEqual([]);
    const b = await as(ADMIN_B, request(app).get(U));
    expect(b.body.items.map((u) => u.id)).toEqual([4]);
  });

  test('list query count does not grow with page size; bad sort → 400; no Users permission → 403', async () => {
    db.__calls.n = 0;
    await as(ADMIN_A, request(app).get(U).query({ pageSize: 1 }));
    const one = db.__calls.n;
    db.__calls.n = 0;
    await as(ADMIN_A, request(app).get(U).query({ pageSize: 25 }));
    expect(db.__calls.n).toBe(one);
    expect((await as(ADMIN_A, request(app).get(U).query({ sort: 'PasswordHash' }))).status).toBe(400);
    expect((await as(BOX_A, request(app).get(U))).status).toBe(403);
  });

  test('get: roles + cinemas; tenant B and out-of-scope → 404', async () => {
    const res = await get(ADMIN_A, 7);
    expect(res.body).toMatchObject({ id: 7, email: 'ravi@a.test', cinemaIds: [100], status: 'ACTIVE' });
    expect(res.body).not.toHaveProperty('passwordHash');
    expect((await get(ADMIN_B, 7)).status).toBe(404);
    expect((await get(SITE_A, 8)).status).toBe(404);
    expect((await get(SITE_A, 1)).status).toBe(404);
    expect((await get(SITE_A, 7)).status).toBe(200);
  });

  test('a cinema-restricted caller sees only the cinemas they share with the user (A4)', async () => {
    M.UserCinema.rows.push({ Id: 99, TenantId: 10, UserId: 7, CinemaId: 200 });
    expect((await get(ADMIN_A, 7)).body.cinemaIds.sort()).toEqual([100, 200]);
    expect((await get(SITE_A, 7)).body.cinemaIds).toEqual([100]);
  });
});

describe('users: create', () => {
  const body = (extra = {}) => ({
    email: 'New.User@A.test',
    name: 'New User',
    roleIds: [4],
    cinemaIds: [100],
    password: 'new user passphrase',
    ...extra,
  });

  test('201 with roles and cinemas; the password is stored hashed and never shown; audited', async () => {
    const res = await as(ADMIN_A, request(app).post(U)).send(body());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ email: 'new.user@a.test', cinemaIds: [100], status: 'ACTIVE' });
    expect(res.body.roles.map((r) => r.name)).toEqual(['box_office']);
    const stored = M.User.rows.find((u) => u.Id === res.body.id);
    expect(await bcrypt.compare('new user passphrase', stored.PasswordHash)).toBe(true);
    expect(JSON.stringify([res.body, audit.mock.calls.map((c) => c[1])])).not.toMatch(
      /passphrase|\$2[aby]\$/,
    );
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'USER_CREATED' }),
    );
  });

  test('400: no password, or one that breaks the policy (the email included); no user is made', async () => {
    const n = M.User.rows.length;
    const none = await as(ADMIN_A, request(app).post(U)).send(body({ password: undefined }));
    expect(none.body.error.details[0].path).toBe('body.password');
    for (const password of ['short', 'password123', 'NEW.USER@a.test', 'x'.repeat(73)]) {
      const res = await as(ADMIN_A, request(app).post(U)).send(body({ password }));
      expect(res.status).toBe(400);
      expect(res.body.error.details[0]).toMatchObject({ path: 'body.password', type: 'password.policy' });
      expect(JSON.stringify(res.body)).not.toContain(password);
    }
    expect(M.User.rows).toHaveLength(n);
  });

  test('email unique platform-wide: another tenant’s email → 409 DUPLICATE with no tenant hint', async () => {
    const res = await as(ADMIN_A, request(app).post(U)).send(body({ email: 'admin@b.test' }));
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'email' } });
    // The random request id can contain "20"; check everything else.
    const { requestId, ...rest } = res.body.error;
    expect(requestId).toEqual(expect.any(String));
    expect(JSON.stringify(rest)).not.toMatch(/20|tenant/i);
    expect(M.UserRole.rows.filter((r) => r.UserId > 9)).toEqual([]);
  });

  test('400: bad email, unknown role, another tenant’s cinema; 403 without Users:edit', async () => {
    const bad = await as(ADMIN_A, request(app).post(U)).send(body({ email: 'nope' }));
    expect(bad.body.error.details[0].path).toBe('body.email');
    const roleX = await as(ADMIN_A, request(app).post(U)).send(body({ roleIds: [6] }));
    expect(roleX.body.error.details[0]).toMatchObject({ path: 'body.roleIds.0', type: 'ref.invalid' });
    const cinX = await as(ADMIN_A, request(app).post(U)).send(body({ cinemaIds: [300] }));
    expect(cinX.body.error.details[0]).toMatchObject({ path: 'body.cinemaIds.0', type: 'ref.invalid' });
    expect((await as(MGR_A, request(app).post(U)).send(body())).status).toBe(403);
  });

  test('restricted creator: must assign one of their cinemas; can’t grant beyond themselves or tenant-wide roles', async () => {
    const none = await as(SITE_A, request(app).post(U)).send(body({ cinemaIds: [] }));
    expect(none.body.error.details[0].path).toBe('body.cinemaIds');
    const outside = await as(SITE_A, request(app).post(U)).send(body({ cinemaIds: [200] }));
    expect(outside.body.error.details[0].path).toBe('body.cinemaIds.0');
    const admin = await as(SITE_A, request(app).post(U)).send(body({ roleIds: [1] }));
    expect(admin.status).toBe(403);
    const wide = await as(SITE_A, request(app).post(U)).send(body({ roleIds: [3] }));
    expect(wide.status).toBe(403);
    expect(wide.body.error.message).toMatch('report_viewer');
    const ok = await as(SITE_A, request(app).post(U)).send(body({ roleIds: [7] }));
    expect(ok.status).toBe(201);
  });
});

describe('users: update, status, reset', () => {
  test('update: CAS on rowVersion; stale → 409; tenant B → 404; restricted on an outside user → 403', async () => {
    const u = (await get(ADMIN_A, 7)).body;
    const body = {
      email: 'ravi.k@a.test',
      name: 'Ravi K',
      mobile: '+91 98200 00000',
      rowVersion: u.rowVersion,
    };
    const ok = await as(ADMIN_A, request(app).put(`${U}/7`)).send(body);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ email: 'ravi.k@a.test', name: 'Ravi K' });
    expect(refused(await as(ADMIN_A, request(app).put(`${U}/7`)).send(body), 409).code).toBe('STALE_WRITE');
    expect((await as(ADMIN_B, request(app).put(`${U}/7`)).send(body)).status).toBe(404);
    const pune = (await get(ADMIN_A, 8)).body;
    expect(
      (await as(SITE_A, request(app).put(`${U}/8`)).send({ ...body, rowVersion: pune.rowVersion })).status,
    ).toBe(404);
  });

  test('a staff admin can only change users whose permissions they hold themselves (no takeover)', async () => {
    // User 12 at SITE_A's cinema holds cinema_manager (Cinemas:edit), which SITE_A lacks.
    user(12, 10, 'mgr@a.test', { roles: [2], cinemas: [100] });
    const mgr = (await get(SITE_A, 12)).body;
    const body = { email: 'attacker@evil.test', name: 'mgr', mobile: null, rowVersion: mgr.rowVersion };
    const takeover = await as(SITE_A, request(app).put(`${U}/12`)).send(body);
    expect(takeover.status).toBe(403);
    expect(takeover.body.error.message).toMatch('Cinemas:create');
    expect(M.User.rows.find((r) => r.Id === 12).Email).toBe('mgr@a.test');
    expect(
      (
        await as(SITE_A, request(app).post(`${U}/12/reset-password`)).send({
          rowVersion: mgr.rowVersion,
          newPassword: 'attacker passphrase',
        })
      ).status,
    ).toBe(403);
    expect(
      (await as(SITE_A, request(app).post(`${U}/12/deactivate`)).send({ rowVersion: mgr.rowVersion })).status,
    ).toBe(403);
    expect((await put(SITE_A, 12, 'cinemas', { rowVersion: mgr.rowVersion, cinemaIds: [] })).status).toBe(
      403,
    );
    expect(M.User.rows.find((r) => r.Id === 12).PasswordHash).toBeUndefined();
    // A tenant-wide caller is held to the same rule; the tenant admin holds everything.
    expect((await as(HR_A, request(app).put(`${U}/12`)).send(body)).status).toBe(403);
    expect((await as(ADMIN_A, request(app).put(`${U}/12`)).send(body)).status).toBe(200);
  });

  test('changing the email ends the user’s sessions; same email keeps them', async () => {
    M.RefreshToken.rows.push({ Id: 1, TenantId: 10, UserId: 7, RevokedAtUtc: null, RevokedReason: null });
    const u = (await get(ADMIN_A, 7)).body;
    const same = await as(ADMIN_A, request(app).put(`${U}/7`)).send({
      email: 'RAVI@a.test',
      name: 'Ravi K',
      mobile: null,
      rowVersion: u.rowVersion,
    });
    expect(same.status).toBe(200);
    expect(M.RefreshToken.rows[0].RevokedAtUtc).toBeNull();
    const version = () => M.User.rows.find((r) => r.Id === 7).TokenVersion || 0;
    const sameVersion = version();
    const moved = await as(ADMIN_A, request(app).put(`${U}/7`)).send({
      email: 'ravi.k@a.test',
      name: 'Ravi K',
      mobile: null,
      rowVersion: same.body.rowVersion,
    });
    expect(moved.status).toBe(200);
    expect(M.RefreshToken.rows[0]).toMatchObject({ RevokedReason: 'ADMIN' });
    expect(version()).toBe(sameVersion + 1); // A6: issued access tokens die too
  });

  test('own email change needs the current password, counted like a login (A2.1)', async () => {
    M.User.rows.find((r) => r.Id === 1).PasswordHash = bcrypt.hashSync('Right-Password-1', 4);
    const me = (await get(ADMIN_A, 1)).body;
    const body = { email: 'boss@a.test', name: 'Admin', mobile: null, rowVersion: me.rowVersion };
    const missing = await as(ADMIN_A, request(app).put(`${U}/1`)).send(body);
    expect(missing.status).toBe(400);
    expect(missing.body.error.details[0].path).toBe('body.currentPassword');
    expect(system.beginLoginAttempt).not.toHaveBeenCalled();
    const wrong = await as(ADMIN_A, request(app).put(`${U}/1`)).send({ ...body, currentPassword: 'nope' });
    expect(wrong.status).toBe(400);
    expect(system.beginLoginAttempt).toHaveBeenCalledWith({ userId: 1, tenantId: 10 });
    system.beginLoginAttempt.mockResolvedValueOnce({ allowed: false, lockedNow: false, repeated: true });
    const locked = await as(ADMIN_A, request(app).put(`${U}/1`)).send({
      ...body,
      currentPassword: 'Right-Password-1',
    });
    // Each refusal leaves the trail a refused login leaves.
    expect(system.recordAuthAudit.mock.calls.map(([a]) => [a.action, a.userId, a.details.reason])).toEqual([
      ['LOGIN_FAILED', 1, 'bad_current_password'],
      ['LOGIN_FAILED', 1, 'locked'],
    ]);
    expect(locked.status).toBe(400); // a locked account can't be re-emailed by guessing
    expect(system.clearLoginFailures).not.toHaveBeenCalled();
    expect(M.User.rows.find((r) => r.Id === 1).Email).toBe('admin@a.test');
    // The new address can't be the password itself.
    M.User.rows.find((r) => r.Id === 1).PasswordHash = bcrypt.hashSync('Boss@A.test', 4);
    const same = await as(ADMIN_A, request(app).put(`${U}/1`)).send({
      ...body,
      currentPassword: 'Boss@A.test',
    });
    expect(same.body.error.details).toEqual([
      { path: 'body.email', message: 'must not equal your password', type: 'password.policy' },
    ]);
    expect(M.User.rows.find((r) => r.Id === 1).Email).toBe('admin@a.test');
    M.User.rows.find((r) => r.Id === 1).PasswordHash = bcrypt.hashSync('Right-Password-1', 4);
    system.clearLoginFailures.mockClear();
    const ok = await as(ADMIN_A, request(app).put(`${U}/1`)).send({
      ...body,
      currentPassword: 'Right-Password-1',
    });
    expect(ok.status).toBe(200);
    expect(system.clearLoginFailures).toHaveBeenCalledWith({ userId: 1, tenantId: 10 }); // right password
    // Same address (name change only) needs no password.
    const rename = await as(ADMIN_A, request(app).put(`${U}/1`)).send({
      ...body,
      name: 'Boss',
      rowVersion: ok.body.rowVersion,
    });
    expect(rename.status).toBe(200);
  });

  test('D87: a login between two edits does not make the second one stale; another edit does', async () => {
    const me = (await get(ADMIN_A, 9)).body;
    const row = M.User.rows.find((r) => r.Id === 9);
    // what a login writes: SQL Server's own ROWVERSION moves, the edit version doesn't
    Object.assign(row, { LastLoginAtUtc: new Date(), RowVersion: Buffer.alloc(8, 9) });
    const body = { email: row.Email, name: 'After login', mobile: null, rowVersion: me.rowVersion };
    const ok = await as(ADMIN_A, request(app).put(`${U}/9`)).send(body);
    expect(ok.status).toBe(200);
    expect(ok.body.rowVersion).not.toBe(me.rowVersion);
    const stale = await as(ADMIN_A, request(app).put(`${U}/9`)).send(body);
    expect(stale.body.error.code).toBe('STALE_WRITE');
  });

  test('a peer can’t re-email a tenant admin (A2.1)', async () => {
    const peer = (await get(ADMIN_A, 9)).body;
    const res = await as(ADMIN_A, request(app).put(`${U}/9`)).send({
      email: 'mine-now@evil.test',
      name: 'x',
      mobile: null,
      rowVersion: peer.rowVersion,
    });
    expect(res.status).toBe(403);
    expect(M.User.rows.find((r) => r.Id === 9).Email).toBe('second-admin@a.test');
  });

  test('a target’s roles are held (HOLDLOCK) before the permission check (A31)', async () => {
    const u = (await get(ADMIN_A, 7)).body;
    db.__log.length = 0;
    await as(ADMIN_A, request(app).put(`${U}/7`)).send({
      email: 'ravi@a.test',
      name: 'Ravi',
      mobile: null,
      rowVersion: u.rowVersion,
    });
    const ops = db.__log.map((l) => `${l.model}.${l.op}${l.hint ? `:${l.hint}` : ''}`);
    expect(ops.indexOf('Role.findAll:HOLDLOCK')).toBeGreaterThan(-1);
    expect(ops.indexOf('Role.findAll:HOLDLOCK')).toBeLessThan(
      ops.findIndex((o) => o.startsWith('User.update')),
    );
  });

  test('user create/update are rate limited per staff member (A2)', async () => {
    const limited = makeApp(makeEnv(), { userWrites: { limit: 1 } });
    const u = (await get(ADMIN_A, 7)).body;
    const body = { email: 'ravi@a.test', name: 'Ravi', mobile: null, rowVersion: u.rowVersion };
    expect((await as(ADMIN_A, request(limited).put(`${U}/7`)).send(body)).status).toBe(200);
    const again = await as(ADMIN_A, request(limited).put(`${U}/7`)).send(body);
    expect(again.status).toBe(429);
    // Another staff member has their own budget; reads are not limited.
    expect((await as(ADMIN_A, request(limited).get(`${U}/7`))).status).toBe(200);
  });

  test('A2: taken emails use up a small budget of their own; saved users and form errors do not', async () => {
    const limited = makeApp(makeEnv(), { userProbes: { limit: 1 } });
    const add = (email, extra) =>
      as(ADMIN_A, request(limited).post(U)).send({
        email,
        name: 'New',
        password: 'a fresh passphrase',
        ...extra,
      });
    for (const n of [1, 2, 3]) {
      expect((await add(`new${n}@a.test`)).status).toBe(201);
      expect((await add(`new${n}@a.test`, { password: 'short' })).status).toBe(400);
    }
    expect((await add('new1@a.test')).status).toBe(409);
    expect((await add('new9@a.test')).status).toBe(429);
  });

  test('tenant B → 404 on every user write', async () => {
    const u = (await get(ADMIN_A, 7)).body;
    const rv = { rowVersion: u.rowVersion };
    expect((await as(ADMIN_B, request(app).post(`${U}/7/deactivate`)).send(rv)).status).toBe(404);
    expect((await as(ADMIN_B, request(app).post(`${U}/7/activate`)).send(rv)).status).toBe(404);
    expect(
      (
        await as(ADMIN_B, request(app).post(`${U}/7/reset-password`)).send({
          ...rv,
          newPassword: 'other tenant pass',
        })
      ).status,
    ).toBe(404);
    expect((await put(ADMIN_B, 7, 'roles', { ...rv, roleIds: [] })).status).toBe(404);
    expect((await put(ADMIN_B, 7, 'cinemas', { ...rv, cinemaIds: [] })).status).toBe(404);
  });

  test('deactivate revokes every refresh token in the same transaction; activate restores', async () => {
    M.RefreshToken.rows.push({ Id: 1, TenantId: 10, UserId: 7, RevokedAtUtc: null, RevokedReason: null });
    const u = (await get(ADMIN_A, 7)).body;
    const off = await as(ADMIN_A, request(app).post(`${U}/7/deactivate`)).send({ rowVersion: u.rowVersion });
    expect(off.status).toBe(200);
    expect(off.body.status).toBe('INACTIVE');
    expect(M.RefreshToken.rows[0]).toMatchObject({ RevokedReason: 'ADMIN' });
    expect(M.User.rows.find((r) => r.Id === 7).TokenVersion).toBe(1); // A6
    const on = await as(ADMIN_A, request(app).post(`${U}/7/activate`)).send({
      rowVersion: off.body.rowVersion,
    });
    expect(on.body.status).toBe('ACTIVE');
  });

  test('nobody deactivates themselves; the last active tenant admin can’t be deactivated (rolled back)', async () => {
    const me = (await get(ADMIN_A, 1)).body;
    expect(
      (await as(ADMIN_A, request(app).post(`${U}/1/deactivate`)).send({ rowVersion: me.rowVersion })).status,
    ).toBe(403);
    M.RefreshToken.rows.push({ Id: 1, TenantId: 10, UserId: 9, RevokedAtUtc: null, RevokedReason: null });
    M.User.rows.find((r) => r.Id === 1).Status = 'INACTIVE'; // only user 9 is an active admin now
    const nine = (await get(ADMIN_A, 9)).body;
    const res = await as(ADMIN_A, request(app).post(`${U}/9/deactivate`)).send({
      rowVersion: nine.rowVersion,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ reason: 'LAST_ADMIN' });
    expect(M.User.rows.find((r) => r.Id === 9).Status).toBe('ACTIVE');
    expect(M.RefreshToken.rows[0].RevokedAtUtc).toBeNull();
    const hints = db.__log.filter((l) => l.hint).map((l) => `${l.model}:${l.hint}`);
    expect(hints).toEqual(expect.arrayContaining(['Role:UPDLOCK']));
    // A53: one TOP 1 statement, locking reads on both tables.
    expect(sqlSeen).toEqual([ADMIN_REMAINS_SQL]);
    expect(ADMIN_REMAINS_SQL.match(/WITH \(READCOMMITTEDLOCK\)/g)).toHaveLength(2);
    expect(ADMIN_REMAINS_SQL).toMatch(/^SELECT TOP 1 /);
  });

  describe('set password (D95)', () => {
    const set = (p, id, body, on = app) =>
      as(p, request(on).post(`${U}/${id}/reset-password`)).send({
        newPassword: 'a fresh passphrase',
        ...body,
      });
    const row = (id) => M.User.rows.find((r) => r.Id === id);
    const version = async (id) => (await get(ADMIN_A, id)).body.rowVersion;

    test('200: new hash, sessions ended, lock cleared, audited; the password is nowhere', async () => {
      Object.assign(row(7), {
        PasswordHash: '!INVITED',
        TokenVersion: 3,
        FailedLoginCount: 51,
        FailedWindowStartUtc: new Date(),
        LockedUntilUtc: new Date(Date.now() + 6e5),
      });
      M.RefreshToken.rows.push(
        { Id: 1, TenantId: 10, UserId: 7, RevokedAtUtc: null, RevokedReason: null },
        { Id: 2, TenantId: 10, UserId: 8, RevokedAtUtc: null, RevokedReason: null },
      );
      const rowVersion = await version(7);
      const res = await set(ADMIN_A, 7, { rowVersion });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: 7, lockedUntilUtc: null, cinemaIds: [100] });
      expect(res.body.rowVersion).not.toBe(rowVersion);
      expect(await bcrypt.compare('a fresh passphrase', row(7).PasswordHash)).toBe(true);
      expect(row(7)).toMatchObject({
        TokenVersion: 4,
        FailedLoginCount: 0,
        FailedWindowStartUtc: null,
        LockedUntilUtc: null,
      });
      expect(M.RefreshToken.rows.map((r) => r.RevokedReason)).toEqual(['ADMIN', null]);
      const entries = audit.mock.calls.map((c) => c[1]);
      expect(entries).toEqual([{ action: 'USER_PASSWORD_SET', entity: 'User', entityId: 7 }]);
      expect(JSON.stringify(res.body)).not.toMatch(/passphrase|\$2[aby]\$/);
      // the version it returned is good for the next edit; the old one is stale
      expect(refused(await set(ADMIN_A, 7, { rowVersion }), 409).code).toBe('STALE_WRITE');
      expect((await set(ADMIN_A, 7, { rowVersion: res.body.rowVersion })).status).toBe(200);
    });

    test('ends the wait that wrong logins built up', async () => {
      const login = (email) =>
        request(app).post('/api/admin/auth/login').send({ email, password: 'wrong password' });
      for (const email of ['ravi@a.test', 'pune@a.test']) for (let i = 0; i < 5; i += 1) await login(email);
      expect((await login('ravi@a.test')).status).toBe(429);
      expect((await set(ADMIN_A, 7, { rowVersion: await version(7) })).status).toBe(200);
      expect((await login('Ravi@a.test')).status).toBe(401);
      expect((await login('pune@a.test')).status).toBe(429); // only that account's
    });

    test('never your own, never a tenant admin’s, never outside your cinemas or permissions', async () => {
      const before = M.User.rows.map((r) => r.PasswordHash);
      expect((await set(ADMIN_A, 1, { rowVersion: await version(1) })).status).toBe(403);
      const peer = await set(ADMIN_A, 9, { rowVersion: await version(9) });
      expect(peer.status).toBe(403);
      expect(peer.body.error.message).toMatch('platform administrator');
      expect((await set(SITE_A, 8, { rowVersion: await version(8) })).status).toBe(404);
      M.UserCinema.rows.push({ Id: 99, TenantId: 10, UserId: 7, CinemaId: 200 });
      expect((await set(SITE_A, 7, { rowVersion: await version(7) })).status).toBe(403); // also works elsewhere
      expect((await set(MGR_A, 7, { rowVersion: await version(7) })).status).toBe(403); // no Users:edit
      expect((await set(ADMIN_B, 7, { rowVersion: await version(7) })).status).toBe(404);
      expect(M.User.rows.map((r) => r.PasswordHash)).toEqual(before);
      expect(audit).not.toHaveBeenCalled();
    });

    test('a cinema-limited admin sets it for staff of their own cinema', async () => {
      expect((await set(SITE_A, 7, { rowVersion: await version(7) })).status).toBe(200);
    });

    test('400 policy, against the user’s own email too; 400 without rowVersion', async () => {
      const rowVersion = await version(7);
      for (const newPassword of ['short', 'password123', 'Ravi@A.test']) {
        const res = await set(ADMIN_A, 7, { rowVersion, newPassword });
        expect(res.status).toBe(400);
        expect(res.body.error.details[0]).toMatchObject({
          path: 'body.newPassword',
          type: 'password.policy',
        });
        expect(JSON.stringify(res.body)).not.toContain(newPassword);
      }
      expect((await set(ADMIN_A, 7, {})).status).toBe(400);
      expect(row(7).PasswordHash).toBeUndefined();
    });

    test('a full hash pool is a 503 and changes nothing, on create too', async () => {
      const pool = require('@cbp/common/auth/hashPool');
      const { AppError } = require('@cbp/common/errors');
      const rowVersion = await version(7);
      const users = M.User.rows.length;
      const busy = jest
        .spyOn(pool, 'hashOnPool')
        .mockRejectedValue(new AppError(503, 'SERVICE_BUSY', 'busy'));
      try {
        expect((await set(ADMIN_A, 7, { rowVersion })).status).toBe(503);
        const made = await as(ADMIN_A, request(app).post(U)).send({
          email: 'busy@a.test',
          name: 'Busy',
          password: 'a fresh passphrase',
        });
        expect(made.status).toBe(503);
      } finally {
        busy.mockRestore();
      }
      expect(M.User.rows).toHaveLength(users);
      expect(await version(7)).toBe(rowVersion);
      expect(audit).not.toHaveBeenCalled();
    });

    test('changes made while hashing are seen: promoted to tenant admin meanwhile → 403', async () => {
      const pool = require('@cbp/common/auth/hashPool');
      const rowVersion = await version(7);
      const slow = jest.spyOn(pool, 'hashOnPool').mockImplementation(async () => {
        M.UserRole.rows.push({ Id: 900, TenantId: 10, UserId: 7, RoleId: 1 });
        return '$2b$04$hash';
      });
      try {
        expect((await set(ADMIN_A, 7, { rowVersion })).status).toBe(403);
      } finally {
        slow.mockRestore();
      }
      expect(row(7).PasswordHash).toBeUndefined();
    });

    test('rate limited with the other user writes', async () => {
      const limited = makeApp(makeEnv(), { userWrites: { limit: 1 } });
      await set(ADMIN_A, 7, { rowVersion: await version(7) }, limited);
      expect((await set(ADMIN_A, 7, { rowVersion: await version(7) }, limited)).status).toBe(429);
    });
  });
});

describe('users: roles and cinemas tabs', () => {
  test('roles: replace; not your own; beyond your permissions → 403; last admin → 409', async () => {
    const u = (await get(ADMIN_A, 7)).body;
    const ok = await put(ADMIN_A, 7, 'roles', { rowVersion: u.rowVersion, roleIds: [4, 7] });
    expect(ok.status).toBe(200);
    expect(ok.body.roles.map((r) => r.id)).toEqual([4, 7]);
    const site = (await get(SITE_A, 6)).body;
    expect((await put(SITE_A, 6, 'roles', { rowVersion: site.rowVersion, roleIds: [] })).status).toBe(403);
    // SITE_A lacks Cinemas:edit, which cinema_manager holds
    const beyond = await put(SITE_A, 7, 'roles', { rowVersion: ok.body.rowVersion, roleIds: [2] });
    expect(beyond.status).toBe(403);
    expect(beyond.body.error.message).toMatch('Cinemas:create');
    const nine = (await get(ADMIN_A, 9)).body;
    M.User.rows.find((r) => r.Id === 1).Status = 'INACTIVE';
    const last = await put(ADMIN_A, 9, 'roles', { rowVersion: nine.rowVersion, roleIds: [] });
    expect(last.body.error.details).toEqual({ reason: 'LAST_ADMIN' });
    expect(M.UserRole.rows.some((r) => r.UserId === 9 && r.RoleId === 1)).toBe(true);
    expect(
      refused(await put(ADMIN_A, 7, 'roles', { rowVersion: u.rowVersion, roleIds: [4] }), 409).code,
    ).toBe('STALE_WRITE');
    expect((await put(ADMIN_B, 7, 'roles', { rowVersion: u.rowVersion, roleIds: [] })).status).toBe(404);
  });

  test('roles: removing a role also needs its permissions; restricted can’t remove a tenant-wide role', async () => {
    const u = (await get(ADMIN_A, 7)).body;
    const withViewer = await put(ADMIN_A, 7, 'roles', { rowVersion: u.rowVersion, roleIds: [4, 3] });
    // user 7 now holds a tenant-wide role → out of SITE_A's write scope
    expect(
      (await put(SITE_A, 7, 'roles', { rowVersion: withViewer.body.rowVersion, roleIds: [4] })).status,
    ).toBe(403);
  });

  test('cinemas: replace inside scope; restricted can’t assign outside it or touch outside users', async () => {
    const u = (await get(ADMIN_A, 7)).body;
    const ok = await put(ADMIN_A, 7, 'cinemas', { rowVersion: u.rowVersion, cinemaIds: [100, 200] });
    expect(ok.body.cinemaIds).toEqual([100, 200]);
    expect(
      (await put(SITE_A, 7, 'cinemas', { rowVersion: ok.body.rowVersion, cinemaIds: [100] })).status,
    ).toBe(403);
    const back = await put(ADMIN_A, 7, 'cinemas', { rowVersion: ok.body.rowVersion, cinemaIds: [100] });
    const outside = await put(SITE_A, 7, 'cinemas', {
      rowVersion: back.body.rowVersion,
      cinemaIds: [100, 200],
    });
    expect(outside.body.error.details[0].path).toBe('body.cinemaIds.1');
    const site = (await get(SITE_A, 6)).body;
    expect((await put(SITE_A, 6, 'cinemas', { rowVersion: site.rowVersion, cinemaIds: [100] })).status).toBe(
      403,
    );
    expect(
      (await put(ADMIN_A, 7, 'cinemas', { rowVersion: back.body.rowVersion, cinemaIds: [300] })).status,
    ).toBe(400);
  });

  test('assignable roles: only roles within the caller; restricted never sees tenant-wide ones', async () => {
    const site = await as(SITE_A, request(app).get(`${U}/assignable-roles`));
    expect(site.body.items.map((r) => r.name).sort()).toEqual(['box_office', 'site_admin', 'usher']);
    const admin = await as(ADMIN_A, request(app).get(`${U}/assignable-roles`));
    expect(admin.body.items).toHaveLength(6);
  });
});

describe('roles', () => {
  const grid = { Users: ['read'], Bookings: ['create', 'edit', 'read'] };

  test('list + get with the permission grid; tenant B → 404; no Roles permission → 403', async () => {
    const list = await as(ADMIN_A, request(app).get(R));
    expect(list.body.total).toBe(6);
    const usher = list.body.items.find((r) => r.name === 'usher');
    expect(usher).toMatchObject({ isSystem: false, permissions: { Bookings: ['read'] } });
    expect((await as(ADMIN_B, request(app).get(`${R}/5`))).status).toBe(404);
    expect((await as(MGR_A, request(app).get(R))).status).toBe(403);
    db.__calls.n = 0;
    await as(ADMIN_A, request(app).get(R).query({ pageSize: 1 }));
    const one = db.__calls.n;
    db.__calls.n = 0;
    await as(ADMIN_A, request(app).get(R).query({ pageSize: 50 }));
    expect(db.__calls.n).toBe(one);
  });

  test('D99: create and edit are separate, on users and on roles, and neither is granted by the other', async () => {
    // SITE_A's grid without create (keeper) and without edit (adder).
    const grids = { keeper: ['edit', 'read'], adder: ['create', 'read'] };
    const row = (await get(ADMIN_A, 7)).body;
    const newUser = {
      email: 'new@a.test',
      name: 'New',
      password: 'a long enough passphrase',
      roleIds: [7],
      cinemaIds: [100],
    };
    const change = { email: 'ravi@a.test', name: 'Ravi K', mobile: null, rowVersion: row.rowVersion };
    const caller = (actions, fn) =>
      withPrincipal(
        HR_A,
        { permissions: { ...HR_A.permissions, Users: actions, Roles: actions, Bookings: actions } },
        fn,
      );
    await caller(grids.keeper, async () => {
      expect((await as(HR_A, request(app).post(U)).send(newUser)).status).toBe(403);
      expect(
        (await as(HR_A, request(app).post(R)).send({ name: 'door_staff', permissions: {} })).status,
      ).toBe(403);
      expect((await as(HR_A, request(app).get(`${U}/assignable-roles`))).status).toBe(200);
      // box_office holds Bookings:create, which this caller lacks: can't assign it, change a user
      // who has it, set that user's password, or write it into a role.
      const beyond = await put(HR_A, 6, 'roles', { rowVersion: row.rowVersion, roleIds: [4] });
      expect(beyond.status).toBe(403);
      const takeover = await as(HR_A, request(app).put(`${U}/7`)).send(change);
      expect(takeover.status).toBe(403);
      expect(takeover.body.error.message).toMatch('Bookings:create');
      expect(
        (
          await as(HR_A, request(app).post(`${U}/7/reset-password`)).send({
            rowVersion: row.rowVersion,
            newPassword: 'attacker passphrase',
          })
        ).status,
      ).toBe(403);
      const usher = (await as(ADMIN_A, request(app).get(`${R}/7`))).body;
      const grant = await as(HR_A, request(app).put(`${R}/7`)).send({
        name: 'usher',
        permissions: { Bookings: ['create', 'read'] },
        rowVersion: usher.rowVersion,
      });
      expect(grant.status).toBe(403);
      expect(grant.body.error.message).toMatch('Bookings:create');
    });
    await caller(grids.adder, async () => {
      expect((await as(HR_A, request(app).post(U)).send(newUser)).status).toBe(201);
      expect((await as(HR_A, request(app).get(`${U}/assignable-roles`))).status).toBe(200);
      expect((await as(HR_A, request(app).put(`${U}/7`)).send(change)).status).toBe(403);
      expect(
        (await as(HR_A, request(app).post(`${U}/7/deactivate`)).send({ rowVersion: row.rowVersion })).status,
      ).toBe(403);
    });
  });

  test('create: only permissions you hold; create needs read; unknown module → 400; duplicate name → 409', async () => {
    // Roles apply to every cinema: a cinema-restricted user can't create or change them.
    const restricted = await as(SITE_A, request(app).post(R)).send({ name: 'door_staff', permissions: grid });
    expect(restricted.status).toBe(403);
    expect(restricted.body.error.message).toMatch('tenant-wide');
    const ok = await as(HR_A, request(app).post(R)).send({ name: 'door_staff', permissions: grid });
    expect(ok.status).toBe(201);
    expect(ok.body.permissions).toEqual({ Bookings: ['create', 'edit', 'read'], Users: ['read'] });
    const beyond = await as(HR_A, request(app).post(R)).send({
      name: 'boss',
      permissions: { Settings: ['read'] },
    });
    expect(beyond.status).toBe(403);
    expect(beyond.body.error.message).toMatch('Settings:read');
    const noRead = await as(ADMIN_A, request(app).post(R)).send({
      name: 'x_role',
      permissions: { Users: ['create'] },
    });
    expect(noRead.body.error.details[0].path).toBe('body.permissions.Users');
    const unknown = await as(ADMIN_A, request(app).post(R)).send({
      name: 'y_role',
      permissions: { Nope: ['read'] },
    });
    expect(unknown.status).toBe(400);
    const dup = await as(ADMIN_A, request(app).post(R)).send({ name: 'usher', permissions: {} });
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'name' } });
    const reserved = await as(ADMIN_A, request(app).post(R)).send({
      name: 'platform_admin',
      permissions: {},
    });
    expect(reserved.status).toBe(400);
  });

  test('tenant B → 404 on role update and delete (tenant-wide callers); nothing changes', async () => {
    const usher = (await as(ADMIN_A, request(app).get(`${R}/7`))).body;
    const put = await as(ADMIN_B, request(app).put(`${R}/7`)).send({
      name: 'usher',
      permissions: {},
      rowVersion: usher.rowVersion,
    });
    expect(put.status).toBe(404);
    const del = await as(ADMIN_B, request(app).delete(`${R}/7`).query({ rowVersion: usher.rowVersion }));
    expect(del.status).toBe(404);
    expect(M.RolePermission.rows.filter((p) => p.RoleId === 7)).toHaveLength(1);
  });

  test('update without a grid → 400, and the role keeps its permissions', async () => {
    const before = (await as(ADMIN_A, request(app).get(`${R}/7`))).body;
    const res = await as(ADMIN_A, request(app).put(`${R}/7`)).send({
      name: 'usher',
      rowVersion: before.rowVersion,
    });
    expect(res.status).toBe(400);
    expect((await as(ADMIN_A, request(app).get(`${R}/7`))).body.permissions).toEqual(before.permissions);
  });

  test('update: system roles and roles you hold → 403; stale → 409; replaces the grid', async () => {
    const sys = (await as(ADMIN_A, request(app).get(`${R}/2`))).body;
    expect(
      (
        await as(ADMIN_A, request(app).put(`${R}/2`)).send({
          name: 'cinema_manager',
          permissions: {},
          rowVersion: sys.rowVersion,
        })
      ).status,
    ).toBe(403);
    user(11, 10, 'hr@a.test', { roles: [5] });
    const mine = (await as(HR_A, request(app).get(`${R}/5`))).body;
    expect(
      (
        await as(HR_A, request(app).put(`${R}/5`)).send({
          name: 'site_admin',
          permissions: {},
          rowVersion: mine.rowVersion,
        })
      ).status,
    ).toBe(403);
    const usher = (await as(ADMIN_A, request(app).get(`${R}/7`))).body;
    const ok = await as(ADMIN_A, request(app).put(`${R}/7`)).send({
      name: 'usher',
      permissions: grid,
      rowVersion: usher.rowVersion,
    });
    expect(ok.body.permissions).toEqual({ Bookings: ['create', 'edit', 'read'], Users: ['read'] });
    expect(M.RolePermission.rows.filter((p) => p.RoleId === 7)).toHaveLength(2);
    const stale = await as(ADMIN_A, request(app).put(`${R}/7`)).send({
      name: 'usher',
      permissions: grid,
      rowVersion: usher.rowVersion,
    });
    expect(stale.body.error.code).toBe('STALE_WRITE');
  });

  test('update re-checks "not a role you hold" after the CAS, with a locking read (A31)', async () => {
    const usher = (await as(HR_A, request(app).get(`${R}/7`))).body;
    // Assigned after the caller's snapshot check would have passed: the post-CAS read sees it.
    user(11, 10, 'hr@a.test', { roles: [5] });
    db.__log.length = 0;
    const res = await as(HR_A, request(app).put(`${R}/7`)).send({
      name: 'usher',
      permissions: { Bookings: ['read'] },
      rowVersion: usher.rowVersion,
    });
    expect(res.status).toBe(200);
    const ops = db.__log.map((l) => `${l.model}.${l.op}${l.hint ? `:${l.hint}` : ''}`);
    const cas = ops.indexOf('Role.update');
    expect(cas).toBeGreaterThan(-1);
    expect(ops.indexOf('UserRole.findOne:READCOMMITTEDLOCK')).toBeGreaterThan(cas);
    // Held role: the post-CAS read refuses and the CAS rolls back.
    M.UserRole.rows.push({ Id: 500, TenantId: 10, UserId: 11, RoleId: 7 });
    const held = (await as(ADMIN_A, request(app).get(`${R}/7`))).body;
    const refused = await as(HR_A, request(app).put(`${R}/7`)).send({
      name: 'usher2',
      permissions: { Bookings: ['read'] },
      rowVersion: held.rowVersion,
    });
    expect(refused.status).toBe(403);
    expect(M.Role.rows.find((r) => r.Id === 7).Name).toBe('usher');
  });

  test('delete: in use → 409 IN_USE (rolled back); unused → 204; system → 403', async () => {
    user(11, 10, 'usher@a.test', { roles: [7] });
    const usher = (await as(ADMIN_A, request(app).get(`${R}/7`))).body;
    const inUse = await as(ADMIN_A, request(app).delete(`${R}/7`).query({ rowVersion: usher.rowVersion }));
    expect(inUse.status).toBe(409);
    expect(inUse.body.error.details).toEqual({ reason: 'IN_USE', usedBy: 'user' });
    expect(M.Role.rows.some((r) => r.Id === 7)).toBe(true);
    M.UserRole.rows.splice(
      M.UserRole.rows.findIndex((r) => r.UserId === 11),
      1,
    );
    const gone = await as(ADMIN_A, request(app).delete(`${R}/7`).query({ rowVersion: usher.rowVersion }));
    expect(gone.status).toBe(204);
    expect(M.RolePermission.rows.some((p) => p.RoleId === 7)).toBe(false);
    const sys = (await as(ADMIN_A, request(app).get(`${R}/4`))).body;
    expect(
      (await as(ADMIN_A, request(app).delete(`${R}/4`).query({ rowVersion: sys.rowVersion }))).status,
    ).toBe(403);
    expect(
      (await as(SITE_A, request(app).delete(`${R}/4`).query({ rowVersion: sys.rowVersion }))).status,
    ).toBe(403);
  });
});
