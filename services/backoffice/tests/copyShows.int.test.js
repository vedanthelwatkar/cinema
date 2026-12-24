'use strict';
// Copying shows against real SQL Server (RLS on): the bulk inserts and the ids they give back, prices with
// their history, a full request in time, and two copies of one day sent at once.
const request = require('supertest');
const { closeDb, withSystemContext } = require('@cbp/db');
const { addDays } = require('@cbp/common/time');
const { setup, sql, showableFilm } = require('./intSetup');

const S = '/api/admin/shows';
let app;
let A;
let B;
let cinemaId;
let screens;
let categoryId;
let film;
const post = (url, body, auth = A.auth) =>
  request(app).post(`/api/admin${url}`).set('Authorization', auth).send(body);
const get = async (path) => ok(await request(app).get(`${S}${path}`).set('Authorization', A.auth), 200);
const ok = (res, status = 201) => {
  expect([res.status, res.body]).toEqual([status, expect.anything()]);
  return res.body;
};

beforeAll(async () => {
  ({
    app,
    tenants: [A, B],
  } = await setup(2));
  const [geo] = await sql(
    `SELECT TOP 1 c.CityId, c.StateId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId
       FROM Master.City c WHERE c.IsActive = 1 ORDER BY c.CityId`,
  );
  const company = ok(
    await post('/masters/companies', {
      name: 'Copy Co',
      shortName: 'Copy',
      companyType: 'PRIVATE_LIMITED',
      pan: 'COPYP1234S',
    }),
  );
  cinemaId = ok(
    await post('/cinemas', {
      companyId: company.id,
      code: 'COPYC',
      name: 'Copy Cinema',
      stateId: geo.StateId,
      cityId: geo.CityId,
      addressLine1: 'Main Road',
      timeZoneId: geo.TimeZoneId,
    }),
  ).id;
  categoryId = ok(
    await post('/masters/seat-categories', { name: 'Gold', code: 'GOLD', colorHex: '#FFAA00' }),
  ).id;
  screens = [];
  for (const n of [1, 2, 3, 4])
    screens.push(
      ok(await post('/screens', { cinemaId, code: `S${n}`, name: `Screen ${n}`, screenType: 'STANDARD' })).id,
    );
  film = await showableFilm(app, A.auth, screens, 'COPY');
});
afterAll(() => closeDb());

const add = async (extra) =>
  ok(
    await post('/shows', {
      ...film,
      prices: [{ seatCategoryId: categoryId, pricePaise: 20000, price3dPaise: 30000 }],
      ...extra,
    }),
  );

test('a copy reads back like its source, on its own date and screen, with its price history', async () => {
  const source = await add({ trailerMinutes: 5, remarks: 'as it was' });
  const date = addDays(film.businessDate, 1);
  const { items } = ok(
    await post('/shows/copy', { showIds: [source.id], dates: [date], screenIds: screens.slice(0, 2) }),
  );
  expect(items.map((i) => [i.screenId, i.error])).toEqual(screens.slice(0, 2).map((id) => [id, null]));
  for (const item of items) {
    const copy = await get(`/${item.id}`);
    expect(copy).toEqual({
      ...source,
      id: item.id,
      screenId: item.screenId,
      screenName: expect.any(String),
      businessDate: date,
      startsAtUtc: new Date(Date.parse(source.startsAtUtc) + 864e5).toISOString(),
      endsAtUtc: new Date(Date.parse(source.endsAtUtc) + 864e5).toISOString(),
      cleaningMinutes: expect.any(Number),
      rowVersion: expect.any(String),
    });
    const history = await get(`/${item.id}/price-history`);
    expect(history.items).toMatchObject([{ oldPricePaise: null, newPricePaise: 20000, source: 'COPY' }]);
  }
  const [log] = await withSystemContext('test:read-audit', () =>
    sql("SELECT COUNT(*) AS n FROM dbo.AuditLog WHERE TenantId = :t AND Action = 'SHOWS_COPIED'", {
      t: A.id,
    }),
  );
  expect(log.n).toBe(1);
  const other = await post('/shows/copy', { showIds: [source.id], dates: [date] }, B.auth);
  expect(ok(other, 400).error.details).toMatchObject([{ path: 'body.showIds.0' }]);
});

test('200 copies are made well within 30 seconds', async () => {
  const from = addDays(film.businessDate, 40);
  for (const screenId of screens)
    for (const time of ['07:00', '10:00', '13:00', '16:00', '19:00'])
      await add({ businessDate: from, screenId, time });
  const dates = Array.from({ length: 10 }, (_, i) => addDays(from, i + 1));
  const started = Date.now();
  const { items } = ok(await post('/shows/copy-days', { cinemaId, fromDate: from, dates }));
  expect(Date.now() - started).toBeLessThan(15000);
  expect(items).toHaveLength(200);
  expect(items.filter((i) => i.error)).toEqual([]);
  expect(new Set(items.map((i) => i.id)).size).toBe(200);
}, 120000);

test('the same day copied twice at once: every slot is filled once (D91)', async () => {
  const fromDate = addDays(film.businessDate, 60);
  for (const screenId of screens) await add({ businessDate: fromDate, screenId });
  const body = { cinemaId, fromDate, dates: [addDays(fromDate, 1), addDays(fromDate, 2)] };
  const answers = await Promise.all([post('/shows/copy-days', body), post('/shows/copy-days', body)]);
  const items = answers.flatMap((r) => ok(r).items);
  expect(items.filter((i) => i.id)).toHaveLength(8);
  expect(items.filter((i) => i.error).map((i) => i.error.code)).toEqual(Array(8).fill('SHOW_OVERLAP'));
});
