'use strict';
// Users against real SQL Server: the role/cinema filters' semi-joins page correctly, and two
// tenant admins deactivating each other at the same moment never leave the tenant without an
// active tenant admin (the tenant_admin role row is the UPDLOCK mutex, D40/D41).
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { closeDb, withSystemContext } = require('@cbp/db');
const { setup, sql } = require('./intSetup');

let app;
let login;
let A;
let B;
const as = (auth, req) => req.set('Authorization', auth);

beforeAll(async () => {
  ({
    app,
    login,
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

test('create: email already used in another tenant → 409 DUPLICATE; the invite is queued in the outbox', async () => {
  const dup = await as(B.auth, request(app).post('/api/admin/users')).send({
    email: `admin-${A.code}@example.test`,
    name: 'Clash',
  });
  expect(dup.status).toBe(409);
  expect(dup.body.error.code).toBe('DUPLICATE');
  const res = await as(B.auth, request(app).post('/api/admin/users')).send({
    email: `invitee-${B.code}@example.test`,
    name: 'Invitee',
  });
  expect(res.status).toBe(201);
  const [row] = await withSystemContext('test:outbox', () =>
    sql(`SELECT TemplateKey FROM dbo.EmailOutbox WHERE TenantId = :t AND [To] = :to`, {
      t: B.id,
      to: `invitee-${B.code}@example.test`,
    }),
  );
  expect(row.TemplateKey).toBe('USER_INVITE');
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
    permissions: { Masters: ['read', 'edit'] },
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
