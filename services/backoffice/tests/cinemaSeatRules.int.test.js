'use strict';
// Cinema seat rules (D83) against real SQL Server with RLS on: seat channel rules and house-seat
// release rules saved as whole lists with the cinema rowVersion, audited, checked against the
// cinema's own screens and seats, and invisible to another tenant.
const request = require('supertest');
const { closeDb, withSystemContext, getSequelize } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { setup, sql } = require('./intSetup');

const API = '/api/admin';
let app;
let A;
let B;
let geo;
const as = (auth, req) => req.set('Authorization', auth);
const fx = {};

async function post(path, body, auth = A.auth) {
  const res = await as(auth, request(app).post(`${API}${path}`)).send(body);
  if (res.status !== 201 && res.status !== 200)
    throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

async function cinemaFor(code, companyId) {
  return post('/cinemas', {
    companyId,
    code,
    name: `Cinema ${code}`,
    stateId: geo.StateId,
    cityId: geo.CityId,
    addressLine1: 'Main Road',
    timeZoneId: geo.TimeZoneId,
  });
}

async function screenWithSeats(cinemaId, code, categoryId) {
  const screen = await post('/screens', { cinemaId, code, name: `Screen ${code}`, screenType: 'STANDARD' });
  const draft = await as(A.auth, request(app).put(`${API}/screens/${screen.id}/layouts/draft`)).send({
    rowVersion: null,
    grid: { rows: 1, cols: 3 },
    seats: [1, 2, 3].map((n) => ({
      row: 'A',
      number: n,
      label: `A${n}`,
      x: n - 1,
      y: 0,
      seatCategoryId: categoryId,
      type: 'NORMAL',
      coupleGroup: null,
    })),
  });
  expect(draft.status).toBe(200);
  await post(`/screens/${screen.id}/layouts/draft/publish`, { rowVersion: draft.body.rowVersion });
  return screen;
}

beforeAll(async () => {
  ({
    app,
    tenants: [A, B],
  } = await setup(2));
  [geo] = await sql(
    `SELECT TOP 1 c.CityId, c.StateId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId
       FROM Master.City c WHERE c.IsActive = 1 ORDER BY c.CityId`,
  );
  const company = await post('/masters/companies', {
    name: 'Rules Co',
    shortName: 'RC',
    companyType: 'PRIVATE_LIMITED',
    pan: 'RULES0001R',
  });
  fx.cat = (
    await post('/masters/seat-categories', { code: 'RGOLD', name: 'Rules Gold', colorHex: '#FFAA00' })
  ).id;
  fx.c1 = await cinemaFor('RUL1', company.id);
  fx.c2 = await cinemaFor('RUL2', company.id);
  fx.s1 = await screenWithSeats(fx.c1.id, 'R1', fx.cat);
  fx.s2 = await screenWithSeats(fx.c2.id, 'R2', fx.cat);
});
afterAll(() => closeDb());

const rv = async (cinemaId) =>
  (await as(A.auth, request(app).get(`${API}/cinemas/${cinemaId}`))).body.rowVersion;

test('seat channel rules: whole list saved with the cinema rowVersion, one touch, audited', async () => {
  const url = `${API}/cinemas/${fx.c1.id}/seat-channel-rules`;
  const first = await as(A.auth, request(app).get(url));
  expect(first.status).toBe(200);
  expect(first.body.items).toEqual([]);

  const counter = startQueryCounter(getSequelize());
  let res;
  try {
    res = await as(A.auth, request(app).put(url)).send({
      rowVersion: first.body.rowVersion,
      items: [
        { blockFor: 'POS', note: 'Online-only cinema' },
        { screenId: fx.s1.id, seatLabel: 'a2', blockFor: 'ONLINE' },
        { screenId: fx.s1.id, seatCategoryId: fx.cat, blockFor: 'ONLINE' },
      ],
    });
  } finally {
    counter.stop();
  }
  expect(res.status).toBe(200);
  const cinemaSql = counter.queries.filter((q) => /\[Cinema\]/.test(q));
  expect(cinemaSql.filter((q) => q.startsWith('UPDATE'))).toHaveLength(1);
  expect(res.body.rowVersion).not.toBe(first.body.rowVersion);
  expect(res.body.items).toEqual([
    { screenId: null, seatCategoryId: null, seatLabel: null, blockFor: 'POS', note: 'Online-only cinema' },
    { screenId: fx.s1.id, seatCategoryId: null, seatLabel: 'A2', blockFor: 'ONLINE', note: null },
    { screenId: fx.s1.id, seatCategoryId: fx.cat, seatLabel: null, blockFor: 'ONLINE', note: null },
  ]);
  expect((await as(A.auth, request(app).get(url))).body.items).toEqual(res.body.items);

  // Stale rowVersion → 409, nothing changed.
  const stale = await as(A.auth, request(app).put(url)).send({
    rowVersion: first.body.rowVersion,
    items: [],
  });
  expect(stale.status).toBe(409);
  expect(stale.body.error.code).toBe('STALE_WRITE');

  let audits;
  await withSystemContext('test:read-audit', async () => {
    audits = await sql(
      `SELECT Action FROM dbo.AuditLog WHERE TenantId = :t AND Entity = 'Cinema' AND EntityId = :id AND Action = 'SEAT_CHANNEL_RULES_REPLACED'`,
      { t: A.id, id: String(fx.c1.id) },
    );
  });
  expect(audits).toHaveLength(1);
});

test("seat channel rules: another cinema's screen, an unknown seat and bad scopes → 400 with paths", async () => {
  const url = `${API}/cinemas/${fx.c1.id}/seat-channel-rules`;
  const res = await as(A.auth, request(app).put(url)).send({
    rowVersion: await rv(fx.c1.id),
    items: [
      { screenId: fx.s2.id, blockFor: 'ONLINE' },
      { screenId: fx.s1.id, seatLabel: 'Z9', blockFor: 'ONLINE' },
    ],
  });
  expect(res.status).toBe(400);
  const paths = res.body.error.details.map((d) => d.path);
  expect(paths).toEqual(expect.arrayContaining(['body.items.0.screenId', 'body.items.1.seatLabel']));

  const shape = await as(A.auth, request(app).put(url)).send({
    rowVersion: await rv(fx.c1.id),
    items: [{ seatLabel: 'A1', blockFor: 'ONLINE' }, { blockFor: 'POS' }, { blockFor: 'POS' }],
  });
  expect(shape.status).toBe(400);
  expect(shape.body.error.details.map((d) => d.path)).toEqual(
    expect.arrayContaining(['body.items.0.seatLabel', 'body.items.2']),
  );
});

test('house release rules: weekdays round-trip as ISO days, dates checked, audited', async () => {
  const url = `${API}/cinemas/${fx.c1.id}/house-release-rules`;
  const res = await as(A.auth, request(app).put(url)).send({
    rowVersion: await rv(fx.c1.id),
    items: [
      { releaseMinutesBeforeShow: 120, daysOfWeek: [6, 7] },
      {
        screenId: fx.s1.id,
        releaseMinutesBeforeShow: 30,
        daysOfWeek: [1, 3, 5],
        fromDate: '2027-01-01',
        toDate: '2027-03-31',
        note: 'Festival',
      },
    ],
  });
  expect(res.status).toBe(200);
  expect(res.body.items).toEqual([
    {
      screenId: null,
      releaseMinutesBeforeShow: 120,
      daysOfWeek: [6, 7],
      fromDate: null,
      toDate: null,
      note: null,
    },
    {
      screenId: fx.s1.id,
      releaseMinutesBeforeShow: 30,
      daysOfWeek: [1, 3, 5],
      fromDate: '2027-01-01',
      toDate: '2027-03-31',
      note: 'Festival',
    },
  ]);
  expect((await as(A.auth, request(app).get(url))).body.items).toEqual(res.body.items);
  let row;
  await withSystemContext('test:read-mask', async () => {
    [row] = await sql(
      `SELECT DaysOfWeek FROM dbo.HouseSeatReleaseRule WHERE TenantId = :t AND CinemaId = :c AND ScreenId IS NULL`,
      { t: A.id, c: fx.c1.id },
    );
  });
  expect(row.DaysOfWeek).toBe(96); // Saturday (bit 5) + Sunday (bit 6)

  const bad = await as(A.auth, request(app).put(url)).send({
    rowVersion: res.body.rowVersion,
    items: [
      { releaseMinutesBeforeShow: 30, daysOfWeek: [1], fromDate: '2027-02-01', toDate: '2027-01-01' },
      { screenId: fx.s2.id, releaseMinutesBeforeShow: 30, daysOfWeek: [1] },
    ],
  });
  expect(bad.status).toBe(400);
  expect(bad.body.error.details.map((d) => d.path)).toEqual(
    expect.arrayContaining(['body.items.0.toDate', 'body.items.1.screenId']),
  );
  const zeroDays = await as(A.auth, request(app).put(url)).send({
    rowVersion: res.body.rowVersion,
    items: [{ releaseMinutesBeforeShow: 30, daysOfWeek: [] }],
  });
  expect(zeroDays.status).toBe(400);
});

test("tenant B gets 404 on tenant A's cinema rules; the broken-seat setting saves on the cinema", async () => {
  for (const tab of ['seat-channel-rules', 'house-release-rules'])
    expect((await as(B.auth, request(app).get(`${API}/cinemas/${fx.c1.id}/${tab}`))).status).toBe(404);

  const got = (await as(A.auth, request(app).get(`${API}/cinemas/${fx.c2.id}`))).body;
  expect(got.showBrokenSeatsOnline).toBe(false);
  const body = Object.fromEntries(
    Object.entries(got).filter(
      ([k]) => !['id', 'isActive', 'createdAtUtc', 'updatedAtUtc', 'createdBy', 'updatedBy'].includes(k),
    ),
  );
  const put = await as(A.auth, request(app).put(`${API}/cinemas/${fx.c2.id}`)).send({
    ...body,
    showBrokenSeatsOnline: true,
  });
  expect(put.status).toBe(200);
  expect(put.body.showBrokenSeatsOnline).toBe(true);
});
