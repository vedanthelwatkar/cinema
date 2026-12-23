'use strict';
// Users against real SQL Server: the role/cinema filters' semi-joins page correctly, and two
// tenant admins deactivating each other at the same moment never leave the tenant without an
// active tenant admin (the tenant_admin role row is the UPDLOCK mutex, D40/D41).
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { closeDb, withSystemContext } = require('@cbp/db');
const { setup, sql, PASSWORD } = require('./intSetup');
const { SAME_ORIGIN } = require('./helpers');

let app;
let login;
let platform;
let A;
let B;
const as = (auth, req) => req.set('Authorization', auth);

beforeAll(async () => {
  ({
    app,
    login,
    platform,
    tenants: [A, B],
  } = await setup(2));
});
afterAll(() => closeDb());

/** A user with the given system role in tenant t, logged in. */
async function staff(t, roleName, tag) {
  const email = `${tag}-${t.code}@example.test`;
  const password = 'second admin passphrase';
  let id;
  await withSystemContext('test:seed-staff', async () => {
    const [u] = await sql(
      `INSERT INTO dbo.[User] (TenantId, Email, PasswordHash, Name) OUTPUT INSERTED.Id AS id VALUES (:t, :e, :h, :n)`,
      { t: t.id, e: email, h: bcrypt.hashSync(password, 4), n: tag },
    );
    id = u.id;
    await sql(
      `INSERT INTO dbo.UserRole (TenantId, UserId, RoleId)
       SELECT :t, :u, r.Id FROM dbo.Role r WHERE r.TenantId = :t AND r.Name = :role AND r.IsSystem = 1`,
      { t: t.id, u: id, role: roleName },
    );
  });
  return { id, auth: await login(email, password) };
}
const rowVersion = async (auth, id) =>
  (await as(auth, request(app).get(`/api/admin/users/${id}`))).body.rowVersion;

test('two admins deactivating each other at once: exactly one wins, one active admin remains', async () => {
  const second = await staff(A, 'tenant_admin', 'second');
  const [rvSecond, rvFirst] = [await rowVersion(A.auth, second.id), await rowVersion(A.auth, A.adminId)];
  const [r1, r2] = await Promise.all([
    as(A.auth, request(app).post(`/api/admin/users/${second.id}/deactivate`)).send({ rowVersion: rvSecond }),
    as(second.auth, request(app).post(`/api/admin/users/${A.adminId}/deactivate`)).send({
      rowVersion: rvFirst,
    }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  // The loser is refused: LAST_ADMIN, or 401/403 if its own account was deactivated first.
  expect(statuses[0]).toBe(200);
  expect(statuses[1]).not.toBe(200);
  const [{ n }] = await withSystemContext('test:count-admins', () =>
    sql(
      `SELECT COUNT(*) AS n FROM dbo.UserRole ur JOIN dbo.[User] u ON u.TenantId = ur.TenantId AND u.Id = ur.UserId
        JOIN dbo.Role r ON r.TenantId = ur.TenantId AND r.Id = ur.RoleId
       WHERE ur.TenantId = :t AND r.Name = 'tenant_admin' AND u.Status = 'ACTIVE'`,
      { t: A.id },
    ),
  );
  expect(n).toBe(1);
});

test('the role filter and status/search filters page over the semi-joins; tenant B sees none of A', async () => {
  const viewer = await staff(B, 'report_viewer', 'viewer');
  const none = await as(B.auth, request(app).get('/api/admin/users').query({ roleId: 999999 }));
  expect(none.status).toBe(200);
  expect(none.body.items).toEqual([]);
  // A6.14: a real role id returns exactly its holders, counted over the semi-join.
  const [role] = await withSystemContext('test:role-id', () =>
    sql("SELECT Id FROM dbo.Role WHERE TenantId = :t AND Name = 'report_viewer' AND IsSystem = 1", {
      t: B.id,
    }),
  );
  const viewers = await as(
    B.auth,
    request(app).get('/api/admin/users').query({ roleId: role.Id, pageSize: 1 }),
  );
  expect(viewers.body).toMatchObject({ total: 1, items: [{ id: viewer.id }] });
  const all = await as(B.auth, request(app).get('/api/admin/users').query({ pageSize: 1 }));
  expect(all.body.total).toBe(2);
  expect(all.body.items).toHaveLength(1);
  const byStatus = await as(
    B.auth,
    request(app).get('/api/admin/users').query({ status: 'ACTIVE', q: 'viewer' }),
  );
  expect(byStatus.body.items.map((u) => u.id)).toEqual([viewer.id]);
  expect((await as(B.auth, request(app).get(`/api/admin/users/${A.adminId}`))).status).toBe(404);
});

test('create: email already used in another tenant → 409 DUPLICATE; a new user signs in with the given password at once', async () => {
  const password = 'what the admin typed';
  const dup = await as(B.auth, request(app).post('/api/admin/users')).send({
    email: `admin-${A.code}@example.test`,
    name: 'Clash',
    password,
  });
  expect(dup.status).toBe(409);
  expect(dup.body.error.code).toBe('DUPLICATE');
  const email = `newbie-${B.code}@example.test`;
  const res = await as(B.auth, request(app).post('/api/admin/users')).send({
    email,
    name: 'Newbie',
    password,
  });
  expect(res.status).toBe(201);
  expect(await login(email, password)).toMatch(/^Bearer /);
});

describe('D95: passwords', () => {
  const session = async (email, password) => {
    const res = await request(app).post('/api/admin/auth/login').send({ email, password });
    return {
      status: res.status,
      auth: `Bearer ${res.body.accessToken}`,
      cookie: cookieOf(res),
    };
  };
  const cookieOf = (res) =>
    ((res.headers['set-cookie'] || []).find((c) => c.startsWith('cbp_rt=')) || '').split(';')[0];
  const me = async (auth) => (await as(auth, request(app).get('/api/admin/auth/me'))).status;
  const refresh = async (cookie) =>
    (await request(app).post('/api/admin/auth/refresh').set(SAME_ORIGIN).set('Cookie', cookie)).status;
  const OLD = 'second admin passphrase';
  /** Audit rows about or by this user, as text: to look for what must not be in them. */
  const auditOf = (id) =>
    withSystemContext('test:audit', () =>
      sql(
        `SELECT [Action] AS action, BeforeJson, AfterJson FROM dbo.AuditLog
          WHERE UserId = :u OR (Entity = 'User' AND EntityId = CAST(:u AS VARCHAR(20)))`,
        { u: id },
      ),
    );

  test('an admin sets a password: old sessions and the old password are refused, the lock is gone, tenant B → 404', async () => {
    const user = await staff(A, 'box_office', 'setpw');
    const email = `setpw-${A.code}@example.test`;
    const before = await session(email, OLD);
    await withSystemContext('test:lock', () =>
      sql(
        `UPDATE dbo.[User] SET FailedLoginCount = 51, LockedUntilUtc = DATEADD(MINUTE, 15, SYSUTCDATETIME()) OUTPUT INSERTED.Id AS id WHERE Id = :u`,
        { u: user.id },
      ),
    );
    const body = { rowVersion: await rowVersion(A.auth, user.id), newPassword: 'set by the admin' };
    const url = `/api/admin/users/${user.id}/reset-password`;
    expect((await as(B.auth, request(app).post(url)).send(body)).status).toBe(404);
    expect(await me(before.auth)).toBe(200);
    const res = await as(A.auth, request(app).post(url)).send(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual((await as(A.auth, request(app).get(`/api/admin/users/${user.id}`))).body);
    expect(await me(before.auth)).toBe(401);
    expect(await refresh(before.cookie)).toBe(401);
    expect((await session(email, OLD)).status).toBe(401);
    expect((await session(email, 'set by the admin')).status).toBe(200);
    const rows = await auditOf(user.id);
    expect(rows.map((r) => r.action)).toContain('USER_PASSWORD_SET');
    expect(JSON.stringify(rows)).not.toMatch(/set by the admin|\$2[aby]\$/);
  });

  test('a user who still holds the invite marker is refused until an admin sets a password', async () => {
    const user = await staff(A, 'box_office', 'invited');
    const email = `invited-${A.code}@example.test`;
    await withSystemContext('test:sentinel', () =>
      sql(`UPDATE dbo.[User] SET PasswordHash = '!INVITED' OUTPUT INSERTED.Id AS id WHERE Id = :u`, {
        u: user.id,
      }),
    );
    expect((await session(email, '!INVITED')).status).toBe(401);
    const res = await as(A.auth, request(app).post(`/api/admin/users/${user.id}/reset-password`)).send({
      rowVersion: await rowVersion(A.auth, user.id),
      newPassword: 'their first passphrase',
    });
    expect(res.status).toBe(200);
    expect((await session(email, 'their first passphrase')).status).toBe(200);
  });

  test('changing your own: wrong current refused; other sessions end, this one goes on; an open email change is stale', async () => {
    const user = await staff(A, 'tenant_admin', 'ownpw');
    const email = `ownpw-${A.code}@example.test`;
    const other = await session(email, OLD);
    const mine = await session(email, OLD);
    const change = (auth, currentPassword) =>
      as(auth, request(app).post('/api/admin/auth/change-password')).send({
        currentPassword,
        newPassword: 'my own new passphrase',
      });
    expect((await change(mine.auth, 'not my password')).status).toBe(400);
    expect(await me(other.auth)).toBe(200);
    const version = await rowVersion(mine.auth, user.id);
    const res = await change(mine.auth, OLD);
    expect(res.status).toBe(200);
    for (const s of [other, mine]) {
      expect(await me(s.auth)).toBe(401);
      expect(await refresh(s.cookie)).toBe(401);
    }
    const auth = `Bearer ${res.body.accessToken}`;
    expect(await me(auth)).toBe(200);
    expect(await refresh(cookieOf(res))).toBe(200);
    expect(await rowVersion(auth, user.id)).not.toBe(version);
    expect((await session(email, OLD)).status).toBe(401);
    expect((await session(email, 'my own new passphrase')).status).toBe(200);
    const rows = await auditOf(user.id);
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['LOGIN_FAILED', 'PASSWORD_CHANGED']));
    expect(JSON.stringify(rows)).not.toMatch(/passphrase|not my password|\$2[aby]\$/);
  });

  test('signing out while a change is being hashed: no new session, the password stays', async () => {
    await staff(A, 'box_office', 'gone');
    const email = `gone-${A.code}@example.test`;
    const s = await session(email, OLD);
    const pool = require('@cbp/common/auth/hashPool');
    const real = pool.hashOnPool;
    const slow = jest.spyOn(pool, 'hashOnPool').mockImplementation(async (...args) => {
      await request(app).post('/api/admin/auth/logout').set(SAME_ORIGIN).set('Cookie', s.cookie);
      return real(...args);
    });
    let res;
    try {
      res = await as(s.auth, request(app).post('/api/admin/auth/change-password')).send({
        currentPassword: OLD,
        newPassword: 'never to be stored',
      });
    } finally {
      slow.mockRestore();
    }
    expect(res.status).toBe(401);
    expect(cookieOf(res)).toBe('');
    expect((await session(email, OLD)).status).toBe(200);
  });

  test('two changes at once with the same current password: exactly one wins', async () => {
    await staff(A, 'box_office', 'race');
    const email = `race-${A.code}@example.test`;
    const s = await session(email, OLD);
    const tries = ['race passphrase one', 'race passphrase two'];
    const answers = await Promise.all(
      tries.map((newPassword) =>
        as(s.auth, request(app).post('/api/admin/auth/change-password')).send({
          currentPassword: OLD,
          newPassword,
        }),
      ),
    );
    expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
    const won = answers.findIndex((r) => r.status === 200);
    expect((await session(email, tries[won])).status).toBe(200);
    expect((await session(email, tries[1 - won])).status).toBe(401);
  });

  test('the platform admin: changes their own password; sets a tenant admin’s; nobody else is reachable that way', async () => {
    const url = `/api/admin/platform/tenants/${B.id}/admin-password`;
    const email = `admin-${B.code}@example.test`;
    const clerk = await staff(B, 'box_office', 'clerk');
    const before = await session(email, PASSWORD);
    const send = (body, to = url, auth = platform) => as(auth, request(app).post(to)).send(body);
    const newPassword = 'from the platform admin';
    expect((await send({ email, newPassword }, url, B.auth)).status).toBe(403);
    // Not a tenant admin, another tenant's admin, an unknown tenant: all the same 404.
    expect((await send({ email: `clerk-${B.code}@example.test`, newPassword })).status).toBe(404);
    expect((await send({ email: `admin-${A.code}@example.test`, newPassword })).status).toBe(404);
    expect((await send({ email, newPassword }, url.replace(`/${B.id}/`, '/2147483647/'))).status).toBe(404);
    expect((await send({ email, newPassword: 'short' })).status).toBe(400);
    expect(await me(clerk.auth)).toBe(200);
    expect(await me(before.auth)).toBe(200);

    expect((await send({ email, newPassword })).status).toBe(204);
    expect(await me(before.auth)).toBe(401);
    expect(await refresh(before.cookie)).toBe(401);
    expect((await session(email, PASSWORD)).status).toBe(401);
    expect((await session(email, newPassword)).status).toBe(200);
    const rows = await auditOf(B.adminId);
    expect(rows.map((r) => r.action)).toContain('TENANT_ADMIN_PASSWORD_SET');
    expect(JSON.stringify(rows)).not.toMatch(/from the platform admin|\$2[aby]\$/);

    const own = await as(platform, request(app).post('/api/admin/auth/change-password')).send({
      currentPassword: 'platform admin passphrase',
      newPassword: 'platform admin passphrase 2',
    });
    expect(own.status).toBe(200);
    expect(await me(platform)).toBe(401);
    expect(await me(`Bearer ${own.body.accessToken}`)).toBe(200);
  });
});

test('A54/R20: user and role writes answer from the loaded row plus OUTPUT INSERTED, matching a fresh read', async () => {
  const target = await staff(A, 'box_office', 'r20');
  const read = async (path) => (await as(A.auth, request(app).get(path))).body;
  const U = `/api/admin/users/${target.id}`;

  const put = await as(A.auth, request(app).put(U)).send({
    email: `r20-${A.code}@example.test`,
    name: 'Renamed',
    mobile: null,
    rowVersion: await rowVersion(A.auth, target.id),
  });
  expect(put.status).toBe(200);
  expect(put.body).toEqual(await read(U));

  const [manager] = await withSystemContext('test:role', () =>
    sql(`SELECT Id FROM dbo.Role WHERE TenantId = :t AND Name = 'cinema_manager' AND IsSystem = 1`, {
      t: A.id,
    }),
  );
  const roles = await as(A.auth, request(app).put(`${U}/roles`)).send({
    roleIds: [manager.Id],
    rowVersion: put.body.rowVersion,
  });
  expect(roles.status).toBe(200);
  expect(roles.body).toEqual(await read(U));

  const created = await as(A.auth, request(app).post('/api/admin/roles')).send({
    name: `r20_${A.code.replace(/-/g, '_')}`,
    permissions: { Masters: ['read'] },
  });
  expect(created.status).toBe(201);
  const R = `/api/admin/roles/${created.body.id}`;
  const updated = await as(A.auth, request(app).put(R)).send({
    name: `r20b_${A.code.replace(/-/g, '_')}`,
    permissions: { Masters: ['read', 'create', 'edit'] },
    rowVersion: created.body.rowVersion,
  });
  expect(updated.status).toBe(200);
  expect(updated.body).toEqual(await read(R));
});

test('D87: changing your own email works although the password check writes to your row; a login does not make an open form stale', async () => {
  const me = await staff(A, 'tenant_admin', 'self');
  const U = `/api/admin/users/${me.id}`;
  const before = await rowVersion(me.auth, me.id);
  await login(`self-${A.code}@example.test`, 'second admin passphrase'); // LastLoginAtUtc changes
  const email = `self2-${A.code}@example.test`;
  const body = { email, name: 'Self', mobile: null, rowVersion: before };
  const wrong = await as(me.auth, request(app).put(U)).send({ ...body, currentPassword: 'not this one' });
  expect(wrong.status).toBe(400);
  const [row] = await withSystemContext('test:audit', () =>
    sql(`SELECT TOP 1 [Action] AS a FROM dbo.AuditLog WHERE UserId = :u ORDER BY Id DESC`, { u: me.id }),
  );
  expect(row.a).toBe('LOGIN_FAILED');
  const ok = await as(me.auth, request(app).put(U)).send({
    ...body,
    currentPassword: 'second admin passphrase',
  });
  expect(ok.status).toBe(200);
  const auth = await login(email, 'second admin passphrase');
  const stale = await as(auth, request(app).put(U)).send(body);
  expect(stale.body.error.code).toBe('STALE_WRITE');
});
