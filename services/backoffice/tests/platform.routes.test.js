'use strict';
jest.mock('../src/services/platform.service');
const request = require('supertest');
const service = require('../src/services/platform.service');
const { NotFoundError } = require('@cbp/common/errors');
const { makeApp, bearer, ADMIN_A, PLATFORM } = require('./helpers');

const BASE = '/api/admin/platform/tenants';
const body = () => ({
  code: 'Acme-Cinemas',
  name: 'Acme Cinemas',
  domains: ['tickets.acme.test'],
  admin: { email: 'Boss@Acme.test', name: 'Boss', password: ' first admin passphrase ' },
});

let app;
beforeEach(() => {
  app = makeApp();
});

describe('POST /platform/tenants', () => {
  test('201 for a platform admin; input normalised; the password kept as typed (D95)', async () => {
    service.createTenant.mockResolvedValue({ id: 7, code: 'acme-cinemas' });
    const res = await request(app).post(BASE).set('Authorization', bearer(PLATFORM)).send(body());
    expect(res.status).toBe(201);
    const [ctx, input, deps] = service.createTenant.mock.calls[0];
    expect(ctx).toMatchObject({ userId: 3, tenantId: null, isPlatformAdmin: true });
    expect(deps.env.BCRYPT_COST).toBe(4);
    expect(input).toMatchObject({
      code: 'acme-cinemas',
      defaultTimeZone: 'Asia/Kolkata',
      admin: { email: 'boss@acme.test', password: ' first admin passphrase ' },
    });
  });

  test('A6.12: tenant colours follow the Brand rule: trimmed and stored as upper-case #RRGGBB', async () => {
    service.createTenant.mockResolvedValue({ id: 7, code: 'acme-cinemas' });
    const res = await request(app)
      .post(BASE)
      .set('Authorization', bearer(PLATFORM))
      .send({ ...body(), primaryColor: ' #a1b2c3 ', secondaryColor: '#FFaa00' });
    expect(res.status).toBe(201);
    expect(service.createTenant.mock.calls[0][1]).toMatchObject({
      primaryColor: '#A1B2C3',
      secondaryColor: '#FFAA00',
    });
  });

  test('401 without a token', async () => {
    expect((await request(app).post(BASE).send(body())).status).toBe(401);
  });

  test('403 for tenant staff, even a tenant_admin with every permission', async () => {
    const res = await request(app).post(BASE).set('Authorization', bearer(ADMIN_A)).send(body());
    expect(res.status).toBe(403);
    expect(service.createTenant).not.toHaveBeenCalled();
  });

  test.each([
    ['bad code', { code: '-x' }],
    ['lower-case zone', { defaultTimeZone: 'asia/kolkata' }],
    ['abbreviation as zone', { defaultTimeZone: 'IST' }],
    ['offset as zone', { defaultTimeZone: '+05:30' }],
    [
      'homoglyph admin email',
      { admin: { email: '\u0430dmin@acme.test', name: 'Boss', password: 'a good passphrase' } },
    ],
    ['no admin password', { admin: { email: 'boss@acme.test', name: 'Boss' } }],
    ['bad colour', { primaryColor: 'red' }],
    ['bad host', { domains: ['http://x.test/'] }],
    ['duplicate hosts', { domains: ['a.test', 'A.test'] }],
    ['missing admin', { admin: undefined }],
  ])('400: %s', async (_n, patch) => {
    const res = await request(app)
      .post(BASE)
      .set('Authorization', bearer(PLATFORM))
      .send({ ...body(), ...patch });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(service.createTenant).not.toHaveBeenCalled();
  });
});

test('unknown fields (status, tenantId, isPlatformAdmin) are stripped before the service (mass assignment)', async () => {
  service.createTenant.mockResolvedValue({ id: 7 });
  const res = await request(app)
    .post(BASE)
    .set('Authorization', bearer(PLATFORM))
    .send({
      ...body(),
      status: 'SUSPENDED',
      tenantId: 99,
      admin: { ...body().admin, isPlatformAdmin: true, tenantId: 1 },
    });
  expect(res.status).toBe(201);
  const input = service.createTenant.mock.calls[0][1];
  expect(input).not.toHaveProperty('status');
  expect(input).not.toHaveProperty('tenantId');
  expect(input.admin).not.toHaveProperty('isPlatformAdmin');
  expect(input.admin).not.toHaveProperty('tenantId');
});

describe('GET /platform/tenants', () => {
  test('200 with defaults applied (page 1, 25, sort by name)', async () => {
    service.listTenants.mockResolvedValue({ items: [], page: 1, pageSize: 25, total: 0 });
    const res = await request(app).get(BASE).set('Authorization', bearer(PLATFORM));
    expect(res.status).toBe(200);
    expect(service.listTenants.mock.calls[0][1]).toMatchObject({ page: 1, pageSize: 25, sort: 'name' });
  });

  test('400 for pageSize > 100 or a sort field not on the allow-list', async () => {
    expect(
      (await request(app).get(`${BASE}?pageSize=101`).set('Authorization', bearer(PLATFORM))).status,
    ).toBe(400);
    expect(
      (await request(app).get(`${BASE}?sort=PasswordHash`).set('Authorization', bearer(PLATFORM))).status,
    ).toBe(400);
  });

  test('403 for tenant staff', async () => {
    expect((await request(app).get(BASE).set('Authorization', bearer(ADMIN_A))).status).toBe(403);
  });
});

describe('GET /platform/tenants/:id', () => {
  test('200', async () => {
    service.getTenant.mockResolvedValue({ id: 7 });
    const res = await request(app).get(`${BASE}/7`).set('Authorization', bearer(PLATFORM));
    expect(res.status).toBe(200);
    expect(service.getTenant.mock.calls[0][1]).toBe(7);
  });

  test('404 standard body for a missing tenant', async () => {
    service.getTenant.mockRejectedValue(new NotFoundError());
    const res = await request(app).get(`${BASE}/999`).set('Authorization', bearer(PLATFORM));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  test('400 for a non-integer id; 403 for tenant staff', async () => {
    expect((await request(app).get(`${BASE}/abc`).set('Authorization', bearer(PLATFORM))).status).toBe(400);
    expect((await request(app).get(`${BASE}/7`).set('Authorization', bearer(ADMIN_A))).status).toBe(403);
  });
});

describe('POST /platform/tenants/:id/admin-password (D95)', () => {
  const send = (p, body, id = 7) =>
    request(app).post(`${BASE}/${id}/admin-password`).set('Authorization', bearer(p)).send(body);
  const good = { email: 'Boss@Acme.test', newPassword: 'a new passphrase here' };

  test('204 for a platform admin, nothing echoed; 404 passes through', async () => {
    service.setTenantAdminPassword.mockResolvedValue();
    const res = await send(PLATFORM, good);
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(service.setTenantAdminPassword.mock.calls[0].slice(1, 3)).toEqual([
      7,
      { email: 'boss@acme.test', newPassword: 'a new passphrase here' },
    ]);
    service.setTenantAdminPassword.mockRejectedValue(new NotFoundError());
    expect((await send(PLATFORM, good)).status).toBe(404);
  });

  test('ends the wait that wrong logins of that admin built up', async () => {
    const system = require('@cbp/db/system');
    const spies = [
      jest.spyOn(system, 'findStaffForLogin').mockResolvedValue(null),
      jest.spyOn(system, 'beginLoginAttempt').mockResolvedValue({ allowed: true, lockedNow: false }),
      jest.spyOn(system, 'recordAuthAudit').mockResolvedValue(),
    ];
    const login = () =>
      request(app)
        .post('/api/admin/auth/login')
        .send({ email: 'boss@acme.test', password: 'wrong password' });
    try {
      for (let i = 0; i < 5; i += 1) await login();
      expect((await login()).status).toBe(429);
      service.setTenantAdminPassword.mockRejectedValue(new NotFoundError());
      await send(PLATFORM, good);
      expect((await login()).status).toBe(429);
      service.setTenantAdminPassword.mockResolvedValue();
      await send(PLATFORM, good);
      expect((await login()).status).toBe(401);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  test('403 for tenant staff, 401 signed out, 400 for a bad body', async () => {
    expect((await send(ADMIN_A, good)).status).toBe(403);
    expect((await request(app).post(`${BASE}/7/admin-password`).send(good)).status).toBe(401);
    expect((await send(PLATFORM, { email: 'x' })).status).toBe(400);
    expect((await send(PLATFORM, good, 'abc')).status).toBe(400);
    expect(service.setTenantAdminPassword).not.toHaveBeenCalled();
  });
});

describe('service-layer guard behind requirePlatformAdmin (A3.1, R14)', () => {
  const svc = jest.requireActual('../src/services/platform.service');
  const staff = {
    principalType: 'staff',
    tenantId: 10,
    userId: 1,
    isPlatformAdmin: false,
    roles: ['tenant_admin'],
  };
  test('tenant staff calling the platform service directly get a 403 ForbiddenError, not a 500', async () => {
    for (const call of [
      () => svc.listTenants(staff, { page: 1, pageSize: 25, sort: 'code' }),
      () => svc.getTenant(staff, 1),
      () => svc.createTenant(staff, { admin: { email: 'a@a.test' } }, { env: {} }),
      () => svc.setTenantAdminPassword(staff, 1, { email: 'a@a.test', newPassword: 'x' }, { env: {} }),
    ])
      await expect(call()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });
  test('a global master write without platform admin is a 403 too', async () => {
    const { createMasterService } = require('../src/masters/createMasterService');
    const { GLOBAL_MASTERS } = require('../src/masters/globalMasters');
    const service = createMasterService(GLOBAL_MASTERS[0]);
    await expect(service.create(staff, { code: 'X', name: 'X' })).rejects.toMatchObject({ status: 403 });
  });
});
