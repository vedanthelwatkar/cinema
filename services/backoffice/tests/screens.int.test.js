'use strict';
// Screens and seat layouts against real SQL Server (RLS on): a 1,000-seat draft goes in with one
// OPENJSON statement (no 2,100-parameter failure) in the same number of queries as 10 seats; the
// filtered unique indexes keep one draft and one current version; the seat map is one query;
// seat blocks write history; another tenant sees nothing.
const request = require('supertest');
const { closeDb, getSequelize, withSystemContext } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { setup, sql } = require('./intSetup');

let app;
let A;
let B;
let geo;
let screen;
let categoryId;
const as = (auth, req) => req.set('Authorization', auth);
const ROWS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const seats = (n) =>
  Array.from({ length: n }, (_, i) => {
    const y = Math.floor(i / 40);
    const row = y < 26 ? ROWS[y] : `A${ROWS[y - 26]}`;
    return {
      row,
      number: (i % 40) + 1,
      label: `${row}${(i % 40) + 1}`,
      x: i % 40,
      y,
      seatCategoryId: categoryId,
      type: 'NORMAL',
      coupleGroup: null,
    };
  });

beforeAll(async () => {
  ({
    app,
    tenants: [A, B],
  } = await setup(2));
  [geo] = await sql(
    `SELECT TOP 1 c.Id AS CityId, c.StateId, (SELECT TOP 1 Id FROM dbo.TimeZone WHERE IanaName = 'Asia/Kolkata') AS TimeZoneId
       FROM dbo.City c WHERE c.IsActive = 1 ORDER BY c.Id`,
  );
  const co = await as(A.auth, request(app).post('/api/admin/masters/companies')).send({
    name: 'Screen Co',
    shortName: 'Scr',
    companyType: 'PRIVATE_LIMITED',
    pan: 'SCRNP1234S',
  });
  const cinema = await as(A.auth, request(app).post('/api/admin/cinemas')).send({
    companyId: co.body.id,
    code: 'SCRC',
    name: 'Screen Cinema',
    stateId: geo.StateId,
    cityId: geo.CityId,
    addressLine1: 'Main Road',
    timeZoneId: geo.TimeZoneId,
  });
  const cat = await as(A.auth, request(app).post('/api/admin/masters/seat-categories')).send({
    name: 'Gold',
    code: 'GOLD',
    colorHex: '#FFAA00',
  });
  categoryId = cat.body.id;
  const res = await as(A.auth, request(app).post('/api/admin/screens')).send({
    cinemaId: cinema.body.id,
    code: 'S1',
    name: 'Screen 1',
    screenType: 'IMAX',
  });
  expect(res.status).toBe(201);
  screen = res.body;
});
afterAll(() => closeDb());

const draft = (body) =>
  as(A.auth, request(app).put(`/api/admin/screens/${screen.id}/layouts/draft`)).send(body);

test('1,000 seats in one OPENJSON insert, same query count as 10; publish; one current; seat map in one query', async () => {
  const counter = startQueryCounter(getSequelize());
  const small = await draft({ rowVersion: null, grid: { rows: 25, cols: 40 }, seats: seats(10) });
  expect(small.status).toBe(200);
  const smallCount = counter.count;
  await as(
    A.auth,
    request(app)
      .delete(`/api/admin/screens/${screen.id}/layouts/draft`)
      .query({ rowVersion: small.body.rowVersion }),
  );
  counter.reset();
  const big = await draft({ rowVersion: null, grid: { rows: 25, cols: 40 }, seats: seats(1000) });
  expect(big.status).toBe(200);
  expect(counter.count).toBe(smallCount);
  expect(big.body.seats).toHaveLength(1000);
  counter.reset();
  const got = await as(A.auth, request(app).get(`/api/admin/screens/${screen.id}/layouts/${big.body.id}`));
  expect(got.body.seats).toHaveLength(1000);
  // authenticate's principal load + the RLS session setup are outside the seat-map query itself
  expect(counter.queries.filter((q) => /FROM dbo\.ScreenLayout l/.test(q))).toHaveLength(1);
  counter.stop();

  const pub = await as(
    A.auth,
    request(app).post(`/api/admin/screens/${screen.id}/layouts/draft/publish`),
  ).send({
    rowVersion: big.body.rowVersion,
  });
  expect(pub.body).toMatchObject({ status: 'PUBLISHED', isCurrent: true });
  const v2 = await draft({ rowVersion: null, grid: { rows: 1, cols: 40 }, seats: seats(40) });
  await as(A.auth, request(app).post(`/api/admin/screens/${screen.id}/layouts/draft/publish`)).send({
    rowVersion: v2.body.rowVersion,
  });
  const [{ n }] = await withSystemContext('test:count-current', () =>
    sql('SELECT COUNT(*) AS n FROM dbo.ScreenLayout WHERE ScreenId = :s AND IsCurrent = 1', { s: screen.id }),
  );
  expect(n).toBe(1);
  const s = await as(A.auth, request(app).get(`/api/admin/screens/${screen.id}`));
  expect(s.body.capacity).toBe(40);
});

test('blocks write history; tenant B sees neither layouts nor blocks', async () => {
  const versions = await as(A.auth, request(app).get(`/api/admin/screens/${screen.id}/layouts`));
  const current = versions.body.items.find((l) => l.isCurrent);
  const layout = await as(A.auth, request(app).get(`/api/admin/screens/${screen.id}/layouts/${current.id}`));
  const seatIds = layout.body.seats.slice(0, 3).map((x) => x.id);
  const res = await as(A.auth, request(app).post(`/api/admin/screens/${screen.id}/seat-blocks`)).send({
    seatIds,
    reason: 'BROKEN',
    fromUtc: new Date(Date.now() + 864e5).toISOString(),
    toUtc: null,
  });
  expect(res.status).toBe(201);
  expect(res.body.items).toHaveLength(3);
  const hist = await as(
    A.auth,
    request(app).get(`/api/admin/screens/${screen.id}/seats/${seatIds[0]}/history`),
  );
  expect(hist.body.items[0]).toMatchObject({
    oldStatus: 'AVAILABLE',
    newStatus: 'BLOCKED',
    reason: 'BROKEN',
  });
  expect(
    (await as(B.auth, request(app).get(`/api/admin/screens/${screen.id}/layouts/${current.id}`))).status,
  ).toBe(404);
  expect((await as(B.auth, request(app).get(`/api/admin/screens/${screen.id}/seat-blocks`))).status).toBe(
    404,
  );
  // The raw-SQL paths (keyset history, OPENJSON seat lookups) are tenant-scoped too.
  expect(
    (await as(B.auth, request(app).get(`/api/admin/screens/${screen.id}/seats/${seatIds[0]}/history`)))
      .status,
  ).toBe(404);
  const foreign = await as(B.auth, request(app).post(`/api/admin/screens/${screen.id}/seat-blocks`)).send({
    seatIds,
    reason: 'BROKEN',
    fromUtc: new Date(Date.now() + 864e5).toISOString(),
    toUtc: null,
  });
  expect(foreign.status).toBe(404);
  // Keyset paging over the real index: one row per page, newest first, then the end.
  const H = `/api/admin/screens/${screen.id}/seats/${seatIds[0]}/history`;
  const p1 = await as(A.auth, request(app).get(H).query({ pageSize: 1 }));
  expect(p1.body.items).toHaveLength(1);
  expect(p1.body.nextCursor).toBeNull(); // one history row for this seat
});
