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
  admin: { email: 'Boss@Acme.test', name: 'Boss' },
});

let app;
beforeEach(() => {
  app = makeApp();
});

describe('POST /platform/tenants', () => {
  test('201 for a platform admin; input normalised; env passed for the invite link (A2.13)', async () => {
    service.createTenant.mockResolvedValue({ id: 7, code: 'acme-cinemas' });
    const res = await request(app).post(BASE).set('Authorization', bearer(PLATFORM)).send(body());
    expect(res.status).toBe(201);
    const [ctx, input, deps] = service.createTenant.mock.calls[0];
    expect(ctx).toMatchObject({ userId: 3, tenantId: null, isPlatformAdmin: true });
    expect(deps.env.ADMIN_APP_URL).toBeDefined();
    expect(input).toMatchObject({
      code: 'acme-cinemas',
      defaultTimeZone: 'Asia/Kolkata',
      admin: { email: 'boss@acme.test' },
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

  test('A2.13: the platform admin no longer sets the first admin’s password → 400', async () => {
    const res = await request(app)
      .post(BASE)
      .set('Authorization', bearer(PLATFORM))
      .send({ ...body(), admin: { ...body().admin, password: 'a long enough passphrase' } });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toBe('body.admin.password');
    expect(service.createTenant).not.toHaveBeenCalled();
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
    ['homoglyph admin email', { admin: { email: '\u0430dmin@acme.test', name: 'Boss' } }],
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
