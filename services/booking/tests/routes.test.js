'use strict';
// The booking routes without a database: who may call them, what they accept, and what the engine is asked.
const { randomUUID } = require('node:crypto');
const request = require('supertest');

jest.mock('@cbp/db', () => ({
  ...jest.requireActual('@cbp/db'),
  withTransaction: jest.fn((ctx, fn) => fn()),
  getModels: () => ({ SalesChannel: { findOne: jest.fn(async () => ({ Id: 77 })) } }),
}));

const { NotFoundError, UnauthenticatedError } = require('@cbp/common/errors');
const { createApp } = require('../src/app');
const { createBookingService } = require('../src/services/booking.service');
const { createAddressHash } = require('../src/services/guestSessions.service');
const { env, tokens } = require('./helpers');

const HOSTS = { 'one.test': 1, 'two.test': 2 };
const SESSION = randomUUID();
const engine = {
  listShows: jest.fn(async () => ({ items: [], page: 1, pageSize: 25, total: 0 })),
  showLayout: jest.fn(async () => ({ showId: 5, seats: [[1, 0, 0, 0, 'A1']] })),
  showStatus: jest.fn(async () => ({ showId: 5, seats: 'A' })),
  getHold: jest.fn(async () => ({ id: 'x' })),
  applyVoucher: jest.fn(async () => ({ id: 'x' })),
  removeVoucher: jest.fn(async () => ({ id: 'x' })),
  extend: jest.fn(async () => ({ id: 'x' })),
  release: jest.fn(async () => ({ id: 'x' })),
  startPayment: jest.fn(async () => ({ paymentId: 'p', bookingId: null })),
  getPayment: jest.fn(async () => ({ id: 'p', state: 'WAITING' })),
};
const app = createApp(env, {
  tokens,
  booking: engine,
  resolveHost: async (host) => HOSTS[host] ?? null,
  loadPrincipal: async (claims, req) => {
    if (claims.tenantId !== req.principal.tenantId) throw new UnauthenticatedError();
    return { tenantId: claims.tenantId, guestSessionId: 9, cinemaIds: null };
  },
});
const inAnHour = () => new Date(Date.now() + 36e5);
const bearer = (tenantId = 1, expiresAt = inAnHour()) =>
  `Bearer ${tokens.signGuest({ sessionId: SESSION, tenantId, expiresAt })}`;
const get = (path, host = 'one.test') => request(app).get(`/api/booking${path}`).set('Host', host);

beforeEach(() => jest.clearAllMocks());

test('anyone on the company’s address reads shows as its website; the company comes from the address only', async () => {
  const res = await get('/shows?cinemaId=3&date=2027-01-05&tenantId=2').set('X-Tenant-Id', '2');
  expect(res.status).toBe(200);
  const [ctx, seller, query] = engine.listShows.mock.calls[0];
  expect(ctx.tenantId).toBe(1);
  expect(seller).toEqual({ side: 'ONLINE', salesChannelId: 77, cinemaIds: null });
  expect(query).toEqual({ cinemaId: 3, date: '2027-01-05', page: 1, pageSize: 25 });
  await get('/shows/5/status', 'two.test').set('X-Forwarded-Host', 'one.test');
  expect(engine.showStatus.mock.calls[0][0].tenantId).toBe(2);
});

test('an unknown address is 404 everywhere, also with a good token', async () => {
  for (const path of ['/shows?cinemaId=1&date=2027-01-05', '/shows/5/layout', `/holds/${randomUUID()}`])
    expect((await get(path, 'nobody.test').set('Authorization', bearer())).status).toBe(404);
  expect((await request(app).post('/api/booking/sessions').set('Host', 'nobody.test')).status).toBe(404);
});

test('a show list needs a real date and a cinema or a film', async () => {
  for (const q of [
    'cinemaId=1',
    'date=2027-01-05',
    'cinemaId=1&date=2027-02-30',
    'cinemaId=1&date=today',
    'movieId=1&date=0000-01-01',
    'movieId=1&date=0001-01-01',
    'movieId=1&date=1899-12-31',
    'movieId=1&date=2100-01-01',
    'movieId=1&date=9999-12-31',
    'cinemaId=x&date=2027-01-05',
    'movieId=1&date=2027-01-05&pageSize=51',
  ])
    expect((await get(`/shows?${q}`)).status).toBe(400);
  expect(engine.listShows).not.toHaveBeenCalled();
});

test('the layout may be kept by the browser and is asked again by its ETag; the status never is', async () => {
  const first = await get('/shows/5/layout');
  expect(first.headers['cache-control']).toBe('private, max-age=300');
  expect(first.headers.etag).toBeTruthy();
  expect((await get('/shows/5/layout').set('If-None-Match', first.headers.etag)).status).toBe(304);
  expect((await get('/shows/5/status')).headers['cache-control']).toBe('no-store');
  engine.showLayout.mockRejectedValueOnce(new NotFoundError('Show not found.'));
  const missing = await get('/shows/5/layout');
  expect([missing.status, missing.headers['cache-control']]).toEqual([404, 'no-store']);
});

test('holds need a guest session of this company that has not run out', async () => {
  const path = `/holds/${randomUUID()}`;
  const customer = tokens.signAccess({
    userId: 9,
    tenantId: 1,
    typ: 'customer',
    aud: 'customer',
    tokenVersion: 0,
  });
  for (const auth of [
    '',
    'Bearer x.y.z',
    bearer(2),
    bearer(1, new Date(Date.now() - 1000)),
    `Bearer ${customer.token}`,
  ])
    expect((await get(path).set('Authorization', auth)).status).toBe(401);
  expect((await get(path).set('Authorization', bearer())).status).toBe(200);
  expect(engine.getHold.mock.calls[0][1]).toMatchObject({
    guestSessionId: 9,
    side: 'ONLINE',
    cinemaIds: null,
  });
  expect((await get('/holds/12').set('Authorization', bearer())).status).toBe(400);
});

test('holding needs an Idempotency-Key and different seat ids, at most 50', async () => {
  const post = (body) =>
    request(app).post('/api/booking/holds').set('Host', 'one.test').set('Authorization', bearer()).send(body);
  for (const body of [
    { showId: 1, seatIds: [] },
    { showId: 1, seatIds: [1, 1] },
    { showId: 1, seatIds: ['a'] },
    { showId: 1, seatIds: Array.from({ length: 51 }, (_, i) => i + 1) },
    { seatIds: [1] },
  ])
    expect((await post(body)).body.error.code).toBe('VALIDATION_ERROR');
  const noKey = await post({ showId: 1, seatIds: [1] });
  expect(noKey.status).toBe(400);
  expect(noKey.body.error.details[0].path).toBe('headers.idempotency-key');
});

test('paying needs a guest, a name, an Indian mobile number and an Idempotency-Key', async () => {
  const path = `/api/booking/holds/${randomUUID()}/payment`;
  const post = (body, auth = bearer()) =>
    request(app).post(path).set('Host', 'one.test').set('Authorization', auth).send(body);
  const good = { name: 'Asha', mobile: '9876543210' };
  expect((await post(good, '')).status).toBe(401);
  for (const body of [
    {},
    { name: 'Asha' },
    { ...good, name: ' ' },
    { ...good, name: 'x'.repeat(101) },
    { ...good, mobile: '1234567890' },
    { ...good, mobile: '+919876543210' },
    { ...good, email: 'nobody' },
    { ...good, email: 'आशा@example.com' },
    { ...good, name: '\u200b' },
    { ...good, name: '\u200d' },
    { ...good, name: 'Asha\u202e' },
    { ...good, name: '12 😀' },
    { ...good, amountPaise: 1 },
  ])
    expect((await post(body)).status).toBe(400);
  expect((await post(good)).body.error.details[0].path).toBe('headers.idempotency-key');
  expect(engine.startPayment).not.toHaveBeenCalled();
});

test('a voucher needs a guest, a code and an Idempotency-Key, and never an amount', async () => {
  const path = `/api/booking/holds/${randomUUID()}/voucher`;
  const put = (body, auth = bearer()) =>
    request(app).put(path).set('Host', 'one.test').set('Authorization', auth).send(body);
  expect((await put({ code: 'ABC' }, '')).status).toBe(401);
  for (const body of [
    {},
    { code: '' },
    { code: 'A B' },
    { code: 'A_B' },
    { code: 'x'.repeat(31) },
    { code: 7 },
    { code: 'ABC', discountPaise: 100 },
  ])
    expect((await put(body)).body.error.code).toBe('VALIDATION_ERROR');
  expect((await put({ code: 'ABC' })).body.error.details[0].path).toBe('headers.idempotency-key');
  expect(engine.applyVoucher).not.toHaveBeenCalled();
});

test('changes to a hold run in the transaction that stores their answer, for the guest who asks', async () => {
  const service = createBookingService({ booking: engine });
  const ctx = { tenantId: 1, guestSessionId: 9, cinemaIds: null };
  const seller = { side: 'ONLINE', salesChannelId: 77, guestSessionId: 9, cinemaIds: null };
  for (const [name, ...input] of [['applyVoucher', 'ABC'], ['removeVoucher'], ['extend'], ['release']]) {
    const answer = jest.fn(async (work) => ({ stored: await work() }));
    expect(await service[name](ctx, 'h', ...input, answer)).toEqual({ stored: { id: 'x' } });
    expect(engine[name].mock.calls).toEqual([[ctx, seller, 'h', ...input]]);
  }
});

test('the state of a payment is for guests, and never kept by a browser', async () => {
  const path = `/payments/${randomUUID()}`;
  expect((await get(path)).status).toBe(401);
  expect((await get('/payments/12').set('Authorization', bearer())).status).toBe(400);
  const res = await get(path).set('Authorization', bearer());
  expect([res.status, res.body.state, res.headers['cache-control']]).toEqual([200, 'WAITING', 'no-store']);
});

test('the gateway sends the customer back to the address they came to, in production always by https', async () => {
  for (const [isProduction, url, notify] of [
    [false, 'http://a.test/payment/p', null],
    [true, 'https://a.test/payment/p', 'https://a.test/api/booking/webhooks/cashfree/acc'],
  ]) {
    const service = createBookingService({ booking: engine, isProduction });
    const site = { protocol: 'http', host: isProduction ? 'A.test:8443' : 'a.test' };
    await service.startPayment({ tenantId: 1 }, 'h', {}, site, (fn) => fn());
    const urls = engine.startPayment.mock.lastCall[4];
    expect([urls.returnUrlOf('p'), urls.notifyUrlOf('cashfree', 'acc')]).toEqual([url, notify]);
  }
});

test('holds are limited per guest, sessions per address', async () => {
  const limited = createApp(env, {
    tokens,
    booking: engine,
    resolveHost: async () => 1,
    loadPrincipal: async () => ({ tenantId: 1, guestSessionId: 9, cinemaIds: null }),
    limits: { holds: { limit: 1 }, sessions: { limit: 1 } },
  });
  const hold = () => request(limited).post('/api/booking/holds').set('Authorization', bearer()).send({});
  expect([(await hold()).status, (await hold()).status]).toEqual([400, 429]);
  await request(limited).post('/api/booking/sessions');
  expect((await request(limited).post('/api/booking/sessions')).status).toBe(429);
});

test('an address is stored as a keyed hash, another one per company', () => {
  const hash = createAddressHash('ab'.repeat(32));
  expect(hash(1, '10.0.0.1')).toMatch(/^[0-9a-f]{64}$/);
  expect(hash(1, '10.0.0.1')).toBe(hash(1, '10.0.0.1'));
  expect(new Set([hash(1, '10.0.0.1'), hash(2, '10.0.0.1'), hash(1, '10.0.0.2')]).size).toBe(3);
  expect(createAddressHash('cd'.repeat(32))(1, '10.0.0.1')).not.toBe(hash(1, '10.0.0.1'));
});
