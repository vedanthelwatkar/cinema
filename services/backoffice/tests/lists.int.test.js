'use strict';
// A6.2/A63: every paginated list sends the same statements for pageSize=1 as for pageSize=100
// against real SQL Server (no N+1 hidden behind a fake). Each list has at least two rows, so a
// per-row query would show up as a larger count. The last test reads the OpenAPI spec and fails
// when a paginated GET has no query-count test here or in the file named for it.
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { closeDb, getSequelize, withSystemContext } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { setup, sql, showableFilm } = require('./intSetup');
const spec = require('../../../openapi/backoffice.json');

const API = '/api/admin';
let app;
let platform;
let A;
const ids = {};
const as = (auth, req) => req.set('Authorization', auth);

async function post(path, body, auth = A.auth) {
  const res = await as(auth, request(app).post(`${API}${path}`)).send(body);
  if (res.status !== 201 && res.status !== 200)
    throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

const ROWS = 'ABC';
const seatsFor = (categoryId) =>
  Array.from({ length: 6 }, (_, i) => ({
    row: ROWS[Math.floor(i / 2)],
    number: (i % 2) + 1,
    label: `${ROWS[Math.floor(i / 2)]}${(i % 2) + 1}`,
    x: i % 2,
    y: Math.floor(i / 2),
    seatCategoryId: categoryId,
    type: 'NORMAL',
    coupleGroup: null,
  }));

beforeAll(async () => {
  ({
    app,
    platform,
    tenants: [A],
  } = await setup(1));
  const [geo] = await sql(
    `SELECT TOP 1 c.CityId, c.StateId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId
       FROM Master.City c WHERE c.IsActive = 1 ORDER BY c.CityId`,
  );
  // A test currency and country (shared by every run on this database, so an existing row is fine).
  const [inr] = await sql("SELECT CurrencyId AS Id FROM Master.Currency WHERE CurrencyCode = 'INR'");
  for (const [path, body] of [
    ['/platform/masters/currencies', { code: 'XTS', name: 'Testing currency', symbol: 'T' }],
    [
      '/platform/masters/countries',
      {
        name: 'Testland',
        iso2: 'ZZ',
        iso3: 'ZZZ',
        phoneCode: '+999',
        currencyId: inr.Id,
        timeZoneId: geo.TimeZoneId,
      },
    ],
  ]) {
    const res = await as(platform, request(app).post(`${API}${path}`)).send(body);
    expect([201, 409]).toContain(res.status);
  }
  // Two rows in every tenant list.
  for (const i of [1, 2]) {
    await post('/masters/territories', { code: `TR${i}`, name: `Territory ${i}`, stateId: geo.StateId });
    await post('/masters/cinema-types', { code: `CT${i}`, name: `Type ${i}` });
    await post('/masters/seat-categories', { code: `SC${i}`, name: `Cat ${i}`, colorHex: '#FFAA00' });
    await post('/masters/distributors', { code: `D${i}`, name: `Distributor ${i}` });
    await post('/masters/people', { code: `P${i}`, name: `Person ${i}` });
    await post('/roles', {
      name: `lists_${i}_${A.code.replace(/-/g, '_')}`,
      permissions: { Masters: ['read'] },
    });
  }
  const companies = [];
  for (const i of [1, 2])
    companies.push(
      await post('/masters/companies', {
        name: `List Co ${i}`,
        shortName: `LC${i}`,
        companyType: 'PRIVATE_LIMITED',
        pan: `LISTC000${i}L`,
      }),
    );
  for (const c of companies)
    await post('/payment-accounts', { companyId: c.id, appId: `APP-${c.id}`, secretKey: 'list-test' });
  for (const i of [1, 2])
    await post('/vouchers', {
      name: `Voucher ${i}`,
      codeType: 'GENERATED',
      codeCount: 2,
      discountType: 'FLAT',
      valuePaise: 5000,
      validFromUtc: '2027-01-01T00:00:00Z',
      validToUtc: '2027-02-01T00:00:00Z',
    });
  for (const i of [1, 2])
    await post('/masters/brands', { companyId: companies[0].id, code: `B${i}`, name: `Brand ${i}` });
  const cinemas = [];
  for (const i of [1, 2])
    cinemas.push(
      await post('/cinemas', {
        companyId: companies[0].id,
        code: `LC${i}`,
        name: `List Cinema ${i}`,
        stateId: geo.StateId,
        cityId: geo.CityId,
        addressLine1: 'Main Road',
        timeZoneId: geo.TimeZoneId,
      }),
    );
  for (const c of cinemas)
    await post('/tax/show-tax-rules', {
      cinemaId: c.id,
      amountPaise: 1000,
      effectiveFromUtc: '2026-04-01T00:00:00Z',
    });
  const screens = [];
  for (const i of [1, 2])
    screens.push(
      await post('/screens', {
        cinemaId: cinemas[0].id,
        code: `S${i}`,
        name: `Screen ${i}`,
        screenType: 'STANDARD',
      }),
    );
  const categories = await as(A.auth, request(app).get(`${API}/masters/seat-categories`));
  const categoryId = categories.body.items[0].id;
  // Two published layout versions on screen 1.
  const screenId = screens[0].id;
  let layout;
  for (let v = 0; v < 2; v += 1) {
    const draft = await as(A.auth, request(app).put(`${API}/screens/${screenId}/layouts/draft`)).send({
      rowVersion: null,
      grid: { rows: 3, cols: 2 },
      seats: seatsFor(categoryId),
    });
    expect(draft.status).toBe(200);
    layout = await post(`/screens/${screenId}/layouts/draft/publish`, { rowVersion: draft.body.rowVersion });
  }
  const map = await as(A.auth, request(app).get(`${API}/screens/${screenId}/layouts/${layout.id}`));
  const [s1, s2] = map.body.seats;
  // Two blocks on seat 1 (two history rows), one on seat 2.
  const block = (seatIds, days) =>
    post(`/screens/${screenId}/seat-blocks`, {
      seatIds,
      reason: 'BROKEN',
      fromUtc: new Date(Date.now() + days * 864e5).toISOString(),
      toUtc: new Date(Date.now() + (days + 1) * 864e5).toISOString(),
    });
  await block([s1.id], 1);
  await block([s1.id, s2.id], 3);
  // A second user (the users list loads roles and cinemas per page, not per row).
  await withSystemContext('test:seed-list-user', async () => {
    const [u] = await sql(
      `INSERT INTO dbo.[User] (TenantId, Email, PasswordHash, Name) OUTPUT INSERTED.Id AS id VALUES (:t, :e, :h, 'Second')`,
      { t: A.id, e: `second-${A.code}@example.test`, h: bcrypt.hashSync('x', 4) },
    );
    await sql(
      `INSERT INTO dbo.UserRole (TenantId, UserId, RoleId)
       SELECT :t, :u, r.Id FROM dbo.Role r WHERE r.TenantId = :t AND r.Name = 'cinema_manager' AND r.IsSystem = 1`,
      { t: A.id, u: u.id },
    );
    await sql('INSERT INTO dbo.UserCinema (TenantId, UserId, CinemaId) VALUES (:t, :u, :c)', {
      t: A.id,
      u: u.id,
      c: cinemas[0].id,
    });
  });
  // Two shows of different films on different screens; the first with two price changes.
  const price = (pricePaise) => [{ seatCategoryId: categoryId, pricePaise }];
  const first = await showableFilm(app, A.auth, [screenId], 'LF1');
  const second = await showableFilm(app, A.auth, [screens[1].id], 'LF2');
  const show = await post('/shows', { ...first, prices: price(20000) });
  await post('/shows', second);
  const repriced = await as(A.auth, request(app).put(`${API}/shows/${show.id}`)).send({
    ...first,
    rowVersion: show.rowVersion,
    prices: price(25000),
  });
  expect(repriced.status).toBe(200);
  const day = first.businessDate;
  Object.assign(ids, {
    screenId,
    seatId: s1.id,
    showId: show.id,
    schedule: `cinemaId=${cinemas[0].id}&fromDate=${day}&toDate=${day}`,
  });
});
afterAll(() => closeDb());

const GLOBAL = [
  'censor-ratings',
  'cinema-grades',
  'cinema-territories',
  'cinema-tiers',
  'cities',
  'countries',
  'currencies',
  'banks',
  'business-hours',
  'film-industries',
  'film-territories',
  'genres',
  'languages',
  'modules',
  'movie-formats',
  'payment-gateways',
  'payment-modes',
  'projection-types',
  'sound-formats',
  'states',
  'time-zones',
  'units-of-measure',
];

/** [spec path, request path (function: ids are known only after setup), who]. Every row has all
 * three: a row shorter than the test's parameter list makes Jest treat the last one as done(). */
const TENANT_LISTS = [
  ['/cinemas', () => '/cinemas'],
  ['/payment-accounts', () => '/payment-accounts'],
  ['/vouchers', () => '/vouchers'],
  ['/screens', () => '/screens'],
  ['/screens/{id}/layouts', () => `/screens/${ids.screenId}/layouts`],
  ['/screens/{id}/seat-blocks', () => `/screens/${ids.screenId}/seat-blocks`],
  ['/screens/{id}/seats/{seatId}/history', () => `/screens/${ids.screenId}/seats/${ids.seatId}/history`],
  ['/shows', () => `/shows?${ids.schedule}`],
  ['/shows/{id}/price-history', () => `/shows/${ids.showId}/price-history`],
  ['/tax/show-tax-rules', () => '/tax/show-tax-rules'],
  ['/users', () => '/users'],
  ['/roles', () => '/roles'],
  ...[
    'brands',
    'cinema-types',
    'companies',
    'distributors',
    'people',
    'sales-channels',
    'seat-categories',
    'territories',
  ].map((k) => [`/masters/${k}`, () => `/masters/${k}`]),
  ...GLOBAL.map((k) => [`/global-masters/${k}`, () => `/global-masters/${k}`]),
];
const LISTS = [
  ...TENANT_LISTS.map(([p, f]) => [p, f, 'tenant']),
  ...GLOBAL.map((k) => [`/platform/masters/${k}`, () => `/platform/masters/${k}`, 'platform']),
];

// Paginated lists whose query-count test lives in another file.
const ELSEWHERE = {
  '/movies': 'movies.int.test.js',
  '/tax/policies': 'tax.int.test.js',
  '/platform/tenants': 'backoffice.int.test.js',
  '/masters/areas': 'masters.int.test.js',
  '/address/pincodes/{pin}': 'address.int.test.js',
  '/bookings': 'bookings.int.test.js',
  '/vouchers/{id}/usage': 'vouchers.int.test.js (needs a sale)',
  '/refunds': 'bookings.int.test.js',
  '/payments/needing-attention': 'bookings.int.test.js',
};

test.each(LISTS)('GET %s: pageSize=1 and pageSize=100 send the same statements', async (_, path, who) => {
  const auth = who === 'platform' ? platform : A.auth;
  const get = async (pageSize) => {
    const counter = startQueryCounter(getSequelize());
    try {
      const res = await as(auth, request(app).get(`${API}${path()}`).query({ pageSize }));
      expect(res.status).toBe(200);
      return { items: res.body.items, count: counter.count };
    } finally {
      counter.stop();
    }
  };
  const small = await get(1);
  const big = await get(100);
  expect(small.items).toHaveLength(1);
  expect(big.items.length).toBeGreaterThanOrEqual(2);
  expect(big.count).toBe(small.count);
});

test('every paginated GET in the spec has a query-count test', () => {
  const covered = new Set([...LISTS.map(([p]) => p), ...Object.keys(ELSEWHERE)]);
  const paginated = Object.entries(spec.paths)
    .filter(([, ops]) => ops.get && (ops.get.parameters || []).some((p) => p.name === 'pageSize'))
    .map(([p]) => p.replace(API, ''));
  expect(paginated.length).toBeGreaterThan(40);
  expect(paginated.filter((p) => !covered.has(p))).toEqual([]);
});
