'use strict';
// Payment accounts on real SQL Server: one in use per company, also when two are saved at once.
const request = require('supertest');
const { closeDb, withTransaction, getModels } = require('@cbp/db');
const { createGatewaySecrets, SECRET_COLUMNS } = require('@cbp/common/gatewaySecrets');
const { setup } = require('./intSetup');

let app;
let env;
let A;
let companyId;
const post = (path, body) => request(app).post(`/api/admin${path}`).set('Authorization', A.auth).send(body);
const account = (extra) =>
  post('/payment-accounts', { companyId, appId: 'APP', secretKey: 'the-secret', ...extra });

beforeAll(async () => {
  ({
    app,
    env,
    tenants: [A],
  } = await setup(1));
  const company = { name: 'Pay Co', shortName: 'PC', companyType: 'PRIVATE_LIMITED', pan: 'PAYCO1234S' };
  companyId = (await post('/masters/companies', company)).body.id;
});
afterAll(() => closeDb());

test('one in use per company and one for all; the key opens again as it is read from the database', async () => {
  const both = await Promise.all([account(), account({ appId: 'APP-B' })]);
  expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
  const refusal = both.find((r) => r.status === 409).body.error;
  expect(refusal).toMatchObject({ code: 'CONFLICT', details: { reason: 'ACCOUNT_EXISTS' } });
  const { id, rowVersion } = both.find((r) => r.status === 201).body;

  // The same App ID twice at once, for all companies: stored once.
  const all = await Promise.all([1, 2].map(() => account({ companyId: null, appId: 'ALL' })));
  expect(all.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(all.find((r) => r.status === 409).body.error.code).toBe('DUPLICATE');
  expect((await account({ companyId: null, appId: 'ALL-2' })).body.error.details).toEqual({
    reason: 'ACCOUNT_EXISTS',
  });

  // Another one only after this one is out of use, and then this one can't come back.
  const off = await post(`/payment-accounts/${id}/deactivate`, { rowVersion });
  expect(off.status).toBe(200);
  const next = await account({ appId: 'APP-2' });
  expect(next.status).toBe(201);
  const back = await post(`/payment-accounts/${id}/activate`, { rowVersion: off.body.rowVersion });
  expect(back.body.error.details).toEqual({ reason: 'ACCOUNT_EXISTS' });

  const changed = await post(`/payment-accounts/${next.body.id}/change-key`, {
    rowVersion: next.body.rowVersion,
    secretKey: 'another-secret',
  });
  expect(changed.status).toBe(200);
  const row = await withTransaction({ tenantId: A.id }, () =>
    getModels().PaymentGatewayConfig.findOne({
      where: { TenantId: A.id, Id: next.body.id },
      attributes: [...SECRET_COLUMNS],
    }),
  );
  expect(createGatewaySecrets(env).credentials(row)).toEqual({
    appId: 'APP-2',
    secretKey: 'another-secret',
    previousSecretKey: 'the-secret',
  });
});
