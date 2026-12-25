'use strict';
// Payment accounts through the real app over the fake database; the unique index and the race: paymentAccounts.int.test.js.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({ PaymentGatewayConfig: {}, Company: {}, Tenant: {} }),
);
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { createGatewaySecrets } = require('@cbp/common/gatewaySecrets');
const { makeApp, makeEnv, bearer, refused, withPrincipal, ADMIN_A, ADMIN_B, BOX_A } = require('./helpers');

const BASE = '/api/admin/payment-accounts';
const { PaymentGatewayConfig, Company } = db.__models;
const as = (p, req) => req.set('Authorization', bearer(p));
const post = (path, body, p = ADMIN_A) => as(p, request(app).post(`${BASE}${path}`)).send(body);
const get = (path, p = ADMIN_A) => as(p, request(app).get(`${BASE}${path}`));
const input = { companyId: 7, appId: 'APP-1', secretKey: 'first-secret' };
const env = makeEnv();
const keys = () => createGatewaySecrets(env).credentials(PaymentGatewayConfig.rows[0]);

let app;
beforeEach(() => {
  PaymentGatewayConfig.rows.length = 0;
  Company.rows.length = 0;
  Company.rows.push(
    { Id: 7, TenantId: 10, IsActive: true },
    { Id: 8, TenantId: 10, IsActive: false },
    { Id: 9, TenantId: 20, IsActive: true },
  );
  audit.mockClear();
  app = makeApp(env);
});

test('the key goes in sealed and never comes out: not in an answer, not in the audit', async () => {
  const made = await post('/', { ...input, secretKey: ' first-secret\n' });
  expect(made.status).toBe(201);
  expect(made.body).toMatchObject({ companyId: 7, appId: 'APP-1', environment: 'SANDBOX', isActive: true });
  expect(keys()).toEqual({ appId: 'APP-1', secretKey: 'first-secret' });
  const { id, rowVersion } = made.body;
  const changed = await post(`/${id}/change-key`, { rowVersion, secretKey: 'second-secret' });
  expect(changed.status).toBe(200);
  expect(keys()).toEqual({ appId: 'APP-1', secretKey: 'second-secret', previousSecretKey: 'first-secret' });
  const seen = JSON.stringify([
    made.body,
    changed.body,
    (await get('/')).body,
    (await get(`/${id}`)).body,
    audit.mock.calls.map(([, entry]) => entry),
    PaymentGatewayConfig.rows,
  ]);
  expect(seen).not.toMatch(/first-secret|second-secret/);
  expect(JSON.stringify((await get('/')).body)).not.toMatch(/gcm2|publicId/i);
  expect(audit.mock.calls.map(([, e]) => e.action)).toEqual([
    'PAYMENT_ACCOUNT_CREATED',
    'PAYMENT_ACCOUNT_KEY_CHANGED',
  ]);
});

test('the environment is the installation’s, whatever the request says', async () => {
  app = makeApp(makeEnv({ PAYMENT_ENVIRONMENT: 'PRODUCTION' }));
  const res = await post('/', { ...input, environment: 'SANDBOX' });
  expect(res.body.environment).toBe('PRODUCTION');
});

test('what is refused, without repeating the key', async () => {
  for (const [wrong, path] of [
    [{ companyId: undefined }, 'body.companyId'],
    [{ companyId: 8 }, 'body.companyId'],
    [{ companyId: 9 }, 'body.companyId'],
    [{ appId: '' }, 'body.appId'],
    [{ appId: input.secretKey }, 'body.appId'],
    [{ appId: 'cfsk_ma_test_x' }, 'body.appId'],
    [{ secretKey: 'with space' }, 'body.secretKey'],
    [{ secretKey: 'x'.repeat(201) }, 'body.secretKey'],
  ]) {
    const error = refused(await post('/', { ...input, ...wrong }), 400);
    expect(error.details.map((d) => d.path)).toEqual([path]);
    expect(JSON.stringify(error)).not.toMatch(/with space|xxx|cfsk_|first-secret/);
  }
  const { id, rowVersion } = (await post('/', input)).body;
  const twice = refused(await post('/', { ...input, companyId: null }), 409);
  expect(twice).toMatchObject({ code: 'DUPLICATE', details: { field: 'appId' } });
  const same = await post(`/${id}/change-key`, { rowVersion, secretKey: input.secretKey });
  expect(refused(same, 400).details[0].path).toBe('body.secretKey');
  const stale = await post(`/${id}/deactivate`, { rowVersion: 'AAAAAAAAAAA=' });
  expect(refused(stale, 409).code).toBe('STALE_WRITE');
});

test('an account of the other environment is shown as not in use and can’t be activated', async () => {
  const { id, rowVersion, isInUse } = (await post('/', input)).body;
  expect(isInUse).toBe(true);
  app = makeApp(makeEnv({ PAYMENT_ENVIRONMENT: 'PRODUCTION' }));
  expect((await get(`/${id}`)).body).toMatchObject({ isActive: true, isInUse: false });
  // Its old payments still need its key, and it can be put away.
  const off = await post(`/${id}/deactivate`, { rowVersion });
  const on = refused(await post(`/${id}/activate`, { rowVersion: off.body.rowVersion }), 409);
  expect(on.details).toEqual({ reason: 'OTHER_ENVIRONMENT' });
});

test('activate and deactivate; not while its company is inactive', async () => {
  const { id, rowVersion } = (await post('/', input)).body;
  const off = await post(`/${id}/deactivate`, { rowVersion });
  expect(off.body.isActive).toBe(false);
  Company.rows[0].IsActive = false;
  const refusal = refused(await post(`/${id}/activate`, { rowVersion: off.body.rowVersion }), 409);
  expect(refusal.details).toMatchObject({ reason: 'REF_INACTIVE' });
  Company.rows[0].IsActive = true;
  expect((await post(`/${id}/activate`, { rowVersion: off.body.rowVersion })).body.isActive).toBe(true);
  const count = async (q) => (await get(`/?${q}`)).body.total;
  expect([await count('isActive=false'), await count('companyId=7'), await count('companyId=8')]).toEqual([
    0, 1, 0,
  ]);
});

test('another company of ours gets 404, no permission 403, staff of some cinemas may only look', async () => {
  const { id, rowVersion } = (await post('/', input)).body;
  const writes = [
    ['change-key', { rowVersion, secretKey: 'other' }],
    ['activate', { rowVersion }],
    ['deactivate', { rowVersion }],
  ];
  refused(await get(`/${id}`, ADMIN_B), 404);
  expect((await get('/', ADMIN_B)).body.total).toBe(0);
  refused(await get('/', BOX_A), 403);
  for (const [verb, body] of writes) {
    refused(await post(`/${id}/${verb}`, body, ADMIN_B), 404);
    refused(await post(`/${id}/${verb}`, body, BOX_A), 403);
  }
  await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
    expect((await get(`/${id}`)).status).toBe(200);
    refused(await post('/', input), 403);
    for (const [verb, body] of writes) refused(await post(`/${id}/${verb}`, body), 403);
  });
  expect(keys().secretKey).toBe(input.secretKey);
});

test('a page costs the same number of queries for one account and for many', async () => {
  await post('/', input);
  const cost = async () => {
    db.__calls.n = 0;
    await get('/');
    return db.__calls.n;
  };
  const one = await cost();
  for (let i = 0; i < 20; i += 1) await post('/', { ...input, appId: `APP-1${i}` });
  expect(await cost()).toBe(one);
});
