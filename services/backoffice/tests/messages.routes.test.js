'use strict';
// The switches and previews of the booking emails through the real app over the fake database.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({ TenantSetting: { UQ: ['TenantId', 'Key'] }, Tenant: {}, Company: {} }),
);
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { makeApp, bearer, refused, withPrincipal, ADMIN_A, ADMIN_B, BOX_A } = require('./helpers');

const URL = '/api/admin/messages';
const { TenantSetting, Tenant, Company } = db.__models;
let app;
const get = (path = '', p = ADMIN_A) =>
  request(app)
    .get(URL + path)
    .set('Authorization', bearer(p));
const put = (kind, body, p = ADMIN_A) =>
  request(app).put(`${URL}/${kind}`).set('Authorization', bearer(p)).send(body);
const on = async (p) =>
  Object.fromEntries((await get('', p)).body.items.map(({ kind, enabled }) => [kind, enabled]));
const ALL = { BOOKING_CONFIRMED: true, BOOKING_CANCELLED: true, PAYMENT_RETURNED: true };

beforeEach(() => {
  TenantSetting.rows.length = 0;
  Tenant.rows.length = 0;
  Tenant.rows.push(
    { Id: 10, Name: 'Tenant A', SupportEmail: 'help@a.test' },
    { Id: 20, Name: 'Tenant B', SupportEmail: null },
  );
  Company.rows.length = 0;
  Company.rows.push(
    { Id: 7, TenantId: 10, Name: 'First & Co', LogoPath: null },
    { Id: 8, TenantId: 10, Name: 'Second Co', LogoPath: null },
    { Id: 9, TenantId: 20, Name: 'Other Co', LogoPath: null },
  );
  audit.mockClear();
  app = makeApp();
});

test('all on without a row; off and on again, audited only when it changes', async () => {
  expect(await on()).toEqual(ALL);
  const off = await put('BOOKING_CANCELLED', { enabled: false });
  expect([off.status, off.body]).toEqual([200, { kind: 'BOOKING_CANCELLED', enabled: false }]);
  expect(await on()).toEqual({ ...ALL, BOOKING_CANCELLED: false });
  expect(await on(ADMIN_B)).toEqual(ALL);
  expect(TenantSetting.rows).toEqual([
    expect.objectContaining({ TenantId: 10, Key: 'EMAIL_BOOKING_CANCELLED', Value: '0' }),
  ]);
  await put('BOOKING_CANCELLED', { enabled: false });
  expect(audit).toHaveBeenCalledTimes(1);
  await put('BOOKING_CANCELLED', { enabled: true });
  expect(await on()).toEqual(ALL);
  expect(audit.mock.calls.map(([, e]) => e.action)).toEqual(['MESSAGE_SWITCHED_OFF', 'MESSAGE_SWITCHED_ON']);
});

test('the preview: the first company or the one asked for, never another company’s', async () => {
  const first = await get('/BOOKING_CONFIRMED/preview');
  expect(first.status).toBe(200);
  expect(first.body.subject).toContain('Sample Film');
  expect(first.body.html).toContain('First &amp; Co');
  expect(first.body.html).toContain('help@a.test');
  expect(first.body.html).toContain('data:image/png;base64,');
  expect((await get('/PAYMENT_RETURNED/preview?companyId=8')).body.html).toContain('Second Co');
  refused(await get('/BOOKING_CONFIRMED/preview?companyId=9'), 404);
  Company.rows.length = 0;
  expect((await get('/BOOKING_CANCELLED/preview')).body.html).toContain('Tenant A');
});

test('what is refused', async () => {
  refused(await put('NOPE', { enabled: true }), 400);
  for (const enabled of [undefined, null, 'false', 0])
    refused(await put('PAYMENT_RETURNED', { enabled }), 400);
  refused(await get('/NOPE/preview'), 400);
  refused(await get('', BOX_A), 403);
  refused(await put('PAYMENT_RETURNED', { enabled: false }, BOX_A), 403);
  await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
    expect((await get()).status).toBe(200);
    refused(await put('PAYMENT_RETURNED', { enabled: false }), 403);
  });
  expect(TenantSetting.rows).toEqual([]);
});
