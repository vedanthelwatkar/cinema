'use strict';
// Users and roles (S1/S2) through the real app over the fake DB: grant rules, self-protection,
// cinema scope, last tenant admin, invite/reset through the outbox, tenant B → 404, query counts.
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
      PasswordResetToken: {},
    },
    { assoc: { User: { userRoles: ['UserRole', 'UserId'], userCinemas: ['UserCinema', 'UserId'] } } },
  ),
);
jest.mock('@cbp/db/system', () => ({ createPasswordReset: jest.fn(async () => true) }));
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const system = require('@cbp/db/system');
const { audit } = require('@cbp/common/audit');
const { MODULES } = require('@cbp/common/constants');
const { makeApp, bearer, ADMIN_A, BOX_A, ADMIN_B, MGR_A, SITE_A, HR_A } = require('./helpers');

const U = '/api/admin/users';
const R = '/api/admin/roles';
const M = db.__models;
const as = (p, req) => req.set('Authorization', bearer(p));
let rv = 1;
const seed = (r) => {
  const b = Buffer.alloc(8);
  b.writeUInt32BE(1000 + rv++, 4);
  return { IsActive: true, RowVersion: b, CreatedAtUtc: new Date(), UpdatedAtUtc: new Date(), ...r };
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
beforeEach(() => {
  for (const mdl of Object.values(M)) mdl.rows.length = 0;
  system.createPasswordReset.mockClear();
  system.createPasswordReset.mockResolvedValue(true);
  audit.mockClear();
  const all = Object.fromEntries(ALL.map((m) => [m, ['delete', 'edit', 'read']]));
  role(1, 10, 'tenant_admin', true, all);
  role(2, 10, 'cinema_manager', true, { Users: ['read'], Cinemas: ['edit', 'read'] });
  role(3, 10, 'report_viewer', true, { Dashboard: ['read'], Reports: ['read'] });
  role(4, 10, 'box_office', true, { Bookings: ['edit', 'read'], Dashboard: ['read'] });
  role(5, 10, 'site_admin', false, { Users: ['edit', 'read'], Screens: ['read'] });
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
});

describe('users: create', () => {
  const body = (extra = {}) => ({
    email: 'New.User@A.test',
    name: 'New User',
    roleIds: [4],
    cinemaIds: [100],
    ...extra,
  });

  test('201 with roles and cinemas; invite queued through the reset flow; audited', async () => {
    const res = await as(ADMIN_A, request(app).post(U)).send(body());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ email: 'new.user@a.test', cinemaIds: [100], status: 'ACTIVE' });
    expect(res.body.roles.map((r) => r.name)).toEqual(['box_office']);
    expect(system.createPasswordReset).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 10,
        templateKey: 'USER_INVITE',
        ttlMinutes: 1440,
        to: 'new.user@a.test',
      }),
    );
    expect(JSON.parse(system.createPasswordReset.mock.calls[0][0].payloadJson).resetUrl).toMatch(
      /\/set-password\?token=[0-9a-f]{64}$/,
    );
    const stored = M.User.rows.find((u) => u.Id === res.body.id);
    expect(stored.PasswordHash).toBe('!INVITED'); // A42: no bcrypt work, no usable password
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'USER_CREATED' }),
    );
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
    expect((await as(ADMIN_A, request(app).put(`${U}/7`)).send(body)).body.error.code).toBe('STALE_WRITE');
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
    expect(takeover.body.error.message).toMatch('Cinemas:edit');
    expect(M.User.rows.find((r) => r.Id === 12).Email).toBe('mgr@a.test');
    expect((await as(SITE_A, request(app).post(`${U}/12/reset-password`))).status).toBe(403);
    expect(
      (await as(SITE_A, request(app).post(`${U}/12/deactivate`)).send({ rowVersion: mgr.rowVersion })).status,
    ).toBe(403);
    expect((await put(SITE_A, 12, 'cinemas', { rowVersion: mgr.rowVersion, cinemaIds: [] })).status).toBe(
      403,
    );
    expect(system.createPasswordReset).not.toHaveBeenCalled();
    // A tenant-wide caller is held to the same rule; the tenant admin holds everything.
    expect((await as(HR_A, request(app).put(`${U}/12`)).send(body)).status).toBe(403);
    expect((await as(ADMIN_A, request(app).put(`${U}/12`)).send(body)).status).toBe(200);
  });

  test('changing the email voids open invite/reset links and sessions; same email keeps them', async () => {
    M.PasswordResetToken.rows.push({ Id: 1, TenantId: 10, UserId: 7, UsedAtUtc: null });
    M.RefreshToken.rows.push({ Id: 1, TenantId: 10, UserId: 7, RevokedAtUtc: null, RevokedReason: null });
    const u = (await get(ADMIN_A, 7)).body;
    const same = await as(ADMIN_A, request(app).put(`${U}/7`)).send({
      email: 'RAVI@a.test',
      name: 'Ravi K',
      mobile: null,
      rowVersion: u.rowVersion,
    });
    expect(same.status).toBe(200);
    expect(M.PasswordResetToken.rows[0].UsedAtUtc).toBeNull();
    const version = () => M.User.rows.find((r) => r.Id === 7).TokenVersion || 0;
    const sameVersion = version();
    const moved = await as(ADMIN_A, request(app).put(`${U}/7`)).send({
      email: 'ravi.k@a.test',
      name: 'Ravi K',
      mobile: null,
      rowVersion: same.body.rowVersion,
    });
    expect(moved.status).toBe(200);
    expect(M.PasswordResetToken.rows[0].UsedAtUtc).toBeInstanceOf(Date);
    expect(M.RefreshToken.rows[0]).toMatchObject({ RevokedReason: 'ADMIN' });
    expect(version()).toBe(sameVersion + 1); // A6: issued access tokens die too
  });

  test('tenant B → 404 on every user write', async () => {
    const u = (await get(ADMIN_A, 7)).body;
    const rv = { rowVersion: u.rowVersion };
    expect((await as(ADMIN_B, request(app).post(`${U}/7/deactivate`)).send(rv)).status).toBe(404);
    expect((await as(ADMIN_B, request(app).post(`${U}/7/activate`)).send(rv)).status).toBe(404);
    expect((await as(ADMIN_B, request(app).post(`${U}/7/reset-password`))).status).toBe(404);
    expect((await put(ADMIN_B, 7, 'roles', { ...rv, roleIds: [] })).status).toBe(404);
    expect((await put(ADMIN_B, 7, 'cinemas', { ...rv, cinemaIds: [] })).status).toBe(404);
  });

  test('deactivate revokes every refresh token and open reset/invite link in the same transaction; activate restores', async () => {
    M.RefreshToken.rows.push({ Id: 1, TenantId: 10, UserId: 7, RevokedAtUtc: null, RevokedReason: null });
    M.PasswordResetToken.rows.push({ Id: 1, TenantId: 10, UserId: 7, UsedAtUtc: null });
    const u = (await get(ADMIN_A, 7)).body;
    const off = await as(ADMIN_A, request(app).post(`${U}/7/deactivate`)).send({ rowVersion: u.rowVersion });
    expect(off.status).toBe(200);
    expect(off.body.status).toBe('INACTIVE');
    expect(M.RefreshToken.rows[0]).toMatchObject({ RevokedReason: 'ADMIN' });
    expect(M.User.rows.find((r) => r.Id === 7).TokenVersion).toBe(1); // A6
    expect(M.PasswordResetToken.rows[0].UsedAtUtc).toBeInstanceOf(Date); // R10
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
    expect(hints).toEqual(
      expect.arrayContaining(['Role:UPDLOCK', 'UserRole:READCOMMITTEDLOCK', 'User:READCOMMITTEDLOCK']),
    );
  });

  test('reset-password queues a reset email (202); inactive → 409; cooldown → 409; no Users:edit → 403', async () => {
    const res = await as(ADMIN_A, request(app).post(`${U}/7/reset-password`));
    expect(res.status).toBe(202);
    expect(system.createPasswordReset).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 7, templateKey: 'PASSWORD_RESET', to: 'ravi@a.test' }),
    );
    system.createPasswordReset.mockResolvedValueOnce(false);
    const cool = await as(ADMIN_A, request(app).post(`${U}/7/reset-password`));
    expect(cool.body.error.details).toEqual({ reason: 'COOLDOWN' });
    M.User.rows.find((r) => r.Id === 7).Status = 'INACTIVE';
    const inactive = await as(ADMIN_A, request(app).post(`${U}/7/reset-password`));
    expect(inactive.body.error.details).toEqual({ reason: 'INACTIVE' });
    expect((await as(MGR_A, request(app).post(`${U}/7/reset-password`))).status).toBe(403);
    expect((await as(ADMIN_B, request(app).post(`${U}/7/reset-password`))).status).toBe(404);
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
    expect(beyond.body.error.message).toMatch('Cinemas:edit');
    const nine = (await get(ADMIN_A, 9)).body;
    M.User.rows.find((r) => r.Id === 1).Status = 'INACTIVE';
    const last = await put(ADMIN_A, 9, 'roles', { rowVersion: nine.rowVersion, roleIds: [] });
    expect(last.body.error.details).toEqual({ reason: 'LAST_ADMIN' });
    expect(M.UserRole.rows.some((r) => r.UserId === 9 && r.RoleId === 1)).toBe(true);
    expect((await put(ADMIN_A, 7, 'roles', { rowVersion: u.rowVersion, roleIds: [4] })).body.error.code).toBe(
      'STALE_WRITE',
    );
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
  const grid = { Users: ['read'], Bookings: ['edit', 'read'] };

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

  test('create: only permissions you hold; edit needs read; unknown module → 400; duplicate name → 409', async () => {
    // Roles apply to every cinema: a cinema-restricted user can't create or change them.
    const restricted = await as(SITE_A, request(app).post(R)).send({ name: 'door_staff', permissions: grid });
    expect(restricted.status).toBe(403);
    expect(restricted.body.error.message).toMatch('tenant-wide');
    const ok = await as(HR_A, request(app).post(R)).send({ name: 'door_staff', permissions: grid });
    expect(ok.status).toBe(201);
    expect(ok.body.permissions).toEqual({ Bookings: ['edit', 'read'], Users: ['read'] });
    const beyond = await as(HR_A, request(app).post(R)).send({
      name: 'boss',
      permissions: { Settings: ['read'] },
    });
    expect(beyond.status).toBe(403);
    expect(beyond.body.error.message).toMatch('Settings:read');
    const noRead = await as(ADMIN_A, request(app).post(R)).send({
      name: 'x_role',
      permissions: { Users: ['edit'] },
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
    expect(ok.body.permissions).toEqual({ Bookings: ['edit', 'read'], Users: ['read'] });
    expect(M.RolePermission.rows.filter((p) => p.RoleId === 7)).toHaveLength(2);
    const stale = await as(ADMIN_A, request(app).put(`${R}/7`)).send({
      name: 'usher',
      permissions: grid,
      rowVersion: usher.rowVersion,
    });
    expect(stale.body.error.code).toBe('STALE_WRITE');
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
