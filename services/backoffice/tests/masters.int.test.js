'use strict';
// Generic masters against real SQL Server (RLS on): the M1 cases on a real master (Area),
// system sales channels seeded at tenant creation, and the FilmTerritory state mapping.
const request = require('supertest');
const { closeDb, getSequelize, withSystemContext } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { setup, sql } = require('./intSetup');

let app;
let platform;
let A;
let B;
let city;
const BASE = '/api/admin/masters/areas';
const as = (t, req) => req.set('Authorization', t.auth);

beforeAll(async () => {
  ({
    app,
    platform,
    tenants: [A, B],
  } = await setup(2));
  [city] = await sql('SELECT TOP 1 CityId AS Id FROM Master.City WHERE IsActive = 1 ORDER BY CityId');
});
afterAll(() => closeDb());

test('401 without a token; 400 on invalid body', async () => {
  expect((await request(app).get(BASE)).status).toBe(401);
  const bad = await as(A, request(app).post(BASE)).send({ name: '', code: 'a b' });
  expect(bad.status).toBe(400);
});

test('create → tenant B 404 on get/update/deactivate; RLS hides it from B’s list', async () => {
  const a = await as(A, request(app).post(BASE)).send({
    name: 'Andheri West',
    code: 'ANDW',
    cityId: city.Id,
    pincode: '400053',
  });
  expect(a.status).toBe(201);
  expect((await as(B, request(app).get(`${BASE}/${a.body.id}`))).status).toBe(404);
  const put = await as(B, request(app).put(`${BASE}/${a.body.id}`)).send({
    name: 'X',
    code: 'X',
    rowVersion: a.body.rowVersion,
  });
  expect(put.status).toBe(404);
  const off = await as(B, request(app).post(`${BASE}/${a.body.id}/deactivate`)).send({
    rowVersion: a.body.rowVersion,
  });
  expect(off.status).toBe(404);
  expect((await as(B, request(app).get(`${BASE}?q=ANDW`))).body.total).toBe(0);
});

test('stale rowVersion → 409 STALE_WRITE (real ROWVERSION); duplicate code → 409 DUPLICATE', async () => {
  const a = (await as(A, request(app).post(BASE)).send({ name: 'Bandra', code: 'BAN' })).body;
  const first = await as(A, request(app).put(`${BASE}/${a.id}`)).send({
    name: 'Bandra W',
    code: 'BAN',
    rowVersion: a.rowVersion,
  });
  expect(first.status).toBe(200);
  const second = await as(A, request(app).put(`${BASE}/${a.id}`)).send({
    name: 'Bandra E',
    code: 'BAN',
    rowVersion: a.rowVersion,
  });
  expect(second.status).toBe(409);
  expect(second.body.error.code).toBe('STALE_WRITE');
  const dup = await as(A, request(app).post(BASE)).send({ name: 'Other', code: 'ban' });
  expect(dup.status).toBe(409);
  expect(dup.body.error.details).toEqual({ field: 'code' });
  expect((await as(B, request(app).post(BASE)).send({ name: 'Bandra', code: 'BAN' })).status).toBe(201);
});

test('list query count does not grow with page size', async () => {
  for (let i = 0; i < 5; i += 1)
    await as(A, request(app).post(BASE)).send({ name: `Area ${i}`, code: `AR${i}` });
  const counter = startQueryCounter(getSequelize());
  const small = await as(A, request(app).get(`${BASE}?pageSize=1`));
  const smallCount = counter.count;
  counter.reset();
  const big = await as(A, request(app).get(`${BASE}?pageSize=100`));
  const bigCount = counter.stop();
  expect(small.body.items).toHaveLength(1);
  expect(big.body.items.length).toBeGreaterThanOrEqual(5);
  expect(bigCount).toBe(smallCount);
});

test('tenant creation seeds the five system sales channels (never deactivated) and the client’s cinema types', async () => {
  const list = await as(A, request(app).get('/api/admin/masters/sales-channels?sort=code'));
  expect(list.body.items.map((c) => [c.code, c.isSystem, c.allowedModules])).toEqual([
    ['APP', true, ['TICKETING', 'FNB']],
    ['BMS', true, ['TICKETING', 'FNB']],
    ['BOXOFFICEPOS', true, ['TICKETING']],
    ['DISTRICT', true, ['TICKETING', 'FNB']],
    ['WEB', true, ['TICKETING', 'FNB']],
  ]);
  const types = await as(A, request(app).get('/api/admin/masters/cinema-types?sort=code'));
  expect(types.body.items.map((t) => t.code)).toEqual(
    expect.arrayContaining(['DOME', 'DRIVEIN', 'MINI', 'MULTI', 'SINGLE']),
  );
  const web = list.body.items.find((c) => c.code === 'WEB');
  const off = await as(A, request(app).post(`/api/admin/masters/sales-channels/${web.id}/deactivate`)).send({
    rowVersion: web.rowVersion,
  });
  expect(off.status).toBe(409);
});

test('film territory states (D101): each company its own mapping of the shared territory, under RLS', async () => {
  const [ft] = await sql(
    "SELECT FilmTerritoryId AS id FROM Master.FilmTerritory WHERE FilmTerritoryCode = 'MUM'",
  );
  const url = `/api/admin/masters/film-territories/${ft.id}/states`;
  const empty = (await as(A, request(app).get(url))).body;
  expect(empty.stateIds).toEqual([]);
  const states = await sql(
    'SELECT TOP 2 StateId AS Id FROM Master.State WHERE IsActive = 1 ORDER BY StateId',
  );
  const save = (stateIds) => as(A, request(app).put(url)).send({ rowVersion: empty.rowVersion, stateIds });
  const put = await save(states.map((s) => s.Id));
  expect(put.status).toBe(200);
  expect(put.body.stateIds).toEqual(states.map((s) => s.Id).sort((x, y) => x - y));
  expect((await as(B, request(app).get(url))).body.stateIds).toEqual([]);
  // Two saves from the same starting point: one wins, the other is told to reload.
  const now = (await as(A, request(app).get(url))).body.rowVersion;
  const race = await Promise.all(
    states.map((s) => as(A, request(app).put(url)).send({ rowVersion: now, stateIds: [s.Id] })),
  );
  expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
  const won = race.find((r) => r.status === 200).body.stateIds;
  expect((await as(A, request(app).get(url))).body.stateIds).toEqual(won);
});

// A70: the platform admin from the one setup() above (a second setup() opened a second pool).
describe('global masters', () => {
  test('tenant staff read cities filtered by state; platform edits under Bypass are audited with no tenant', async () => {
    const [mh] = await sql("SELECT StateId AS Id FROM Master.State WHERE StateCode = 'MH'");
    const cities = await as(
      A,
      request(app).get(`/api/admin/global-masters/cities?stateId=${mh.Id}&pageSize=100`),
    );
    expect(cities.status).toBe(200);
    expect(cities.body.items.every((c) => c.stateId === mh.Id)).toBe(true);
    // the names of one page of another list, in one request (D103)
    const ids = cities.body.items.slice(0, 3).map((c) => c.id);
    const named = await as(A, request(app).get(`/api/admin/global-masters/cities?ids=${ids.join(',')}`));
    expect(named.body.items.map((c) => c.id).sort()).toEqual([...ids].sort());
    const genre = await request(app)
      .post('/api/admin/platform/masters/genres')
      .set('Authorization', platform)
      .send({ name: `Genre ${Date.now()}`, sortOrder: 99 });
    expect(genre.status).toBe(201);
    const audited = () =>
      sql(
        "SELECT TenantId FROM dbo.AuditLog WHERE Entity = 'Genre' AND EntityId = :id AND Action = 'MASTER_CREATED'",
        { id: String(genre.body.id) },
      );
    // A6.3: the platform edit is audited once, with no tenant; RLS hides that row from a plain
    // read (fail closed) and only the system context sees it.
    expect(await withSystemContext('test:read-platform-audit', () => audited())).toEqual([
      { TenantId: null },
    ]);
    expect(await audited()).toEqual([]);
    expect(
      (await as(A, request(app).post('/api/admin/platform/masters/genres')).send({ name: 'X' })).status,
    ).toBe(403);
  });
});
