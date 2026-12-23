'use strict';
// Cinema against real SQL Server (RLS on, real principal loader): composite FKs and RLS keep
// tenants apart, and UserCinema restricts a cinema_manager who logs in for real.
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { closeDb, withSystemContext, getSequelize } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { setup, sql } = require('./intSetup');

let app;
let login;
let A;
let B;
let geo;
let platform;
const BASE = '/api/admin/cinemas';
const as = (auth, req) => req.set('Authorization', auth);

beforeAll(async () => {
  ({
    app,
    login,
    platform,
    tenants: [A, B],
  } = await setup(2));
  [geo] = await sql(
    `SELECT TOP 1 c.CityId, c.StateId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId
       FROM Master.City c WHERE c.IsActive = 1 ORDER BY c.CityId`,
  );
});
afterAll(() => closeDb());

async function companyFor(t, pan) {
  const res = await as(t.auth, request(app).post('/api/admin/masters/companies')).send({
    name: `Co ${pan}`,
    shortName: 'Co',
    companyType: 'PRIVATE_LIMITED',
    pan,
  });
  expect(res.status).toBe(201);
  return res.body;
}

async function cinemaFor(t, companyId, code, extra = {}) {
  const res = await as(t.auth, request(app).post(BASE)).send({
    companyId,
    code,
    name: `Cinema ${code}`,
    stateId: geo.StateId,
    cityId: geo.CityId,
    addressLine1: 'Main Road',
    timeZoneId: geo.TimeZoneId,
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body;
}

/** A cinema_manager in tenant t, assigned to `cinemaIds`, logged in through the real endpoint. */
async function manager(t, cinemaIds) {
  const email = `mgr-${t.code}-${cinemaIds.join('-') || 'none'}@example.test`;
  const password = 'cinema manager passphrase';
  await withSystemContext('test:seed-cinema-manager', async () => {
    const [u] = await sql(
      `INSERT INTO dbo.[User] (TenantId, Email, PasswordHash, Name) OUTPUT INSERTED.Id AS id
       VALUES (:t, :e, :h, 'Manager')`,
      { t: t.id, e: email, h: bcrypt.hashSync(password, 4) },
    );
    await sql(
      `INSERT INTO dbo.UserRole (TenantId, UserId, RoleId)
       SELECT :t, :u, r.Id FROM dbo.Role r WHERE r.TenantId = :t AND r.Name = 'cinema_manager' AND r.IsSystem = 1`,
      { t: t.id, u: u.id },
    );
    for (const c of cinemaIds)
      await sql('INSERT INTO dbo.UserCinema (TenantId, UserId, CinemaId) VALUES (:t, :u, :c)', {
        t: t.id,
        u: u.id,
        c,
      });
  });
  return login(email, password);
}

test('business-day start defaults from the tenant setting; tenant B → 404', async () => {
  const co = await companyFor(A, 'AAPFU0939F');
  const c = await cinemaFor(A, co.id, 'INT01');
  expect(c).toMatchObject({ businessHoursId: 2, businessDayStartHour: 6 });
  expect((await as(B.auth, request(app).get(`${BASE}/${c.id}`))).status).toBe(404);
  expect((await as(B.auth, request(app).get(`${BASE}?q=INT01`))).body.total).toBe(0);
});

test('D102: hours any company’s cinema uses keep their start, whoever’s cinema it is', async () => {
  const P = '/api/admin/platform/masters/business-hours';
  const add = async (n) => {
    const res = await as(platform, request(app).post(P)).send({
      code: `LOCK${n}_${A.id}`,
      name: `Lock ${n} ${A.id}`,
      startTime: '04:00',
    });
    expect(res.status).toBe(201);
    return res.body;
  };
  const move = (h) =>
    as(platform, request(app).put(`${P}/${h.id}`)).send({
      code: h.code,
      name: h.name,
      startTime: '05:00',
      rowVersion: h.rowVersion,
    });
  const [used, free] = [await add(1), await add(2)];
  const co = await companyFor(A, 'AAAAA7777A');
  const c = await cinemaFor(A, co.id, 'INTBH', { businessHoursId: used.id });
  expect(c.businessDayStartHour).toBe(4);
  const locked = await move(used);
  expect(locked.status).toBe(400);
  expect(locked.body.error.details[0]).toMatchObject({ path: 'body.startTime', type: 'any.locked' });
  const moved = await move(free);
  expect([moved.status, moved.body.startTime]).toEqual([200, '05:00']);
});

test('UserCinema: assigned cinemas only; none assigned → sees nothing; cannot create', async () => {
  const co = await companyFor(A, 'AAAAA1111A');
  const mine = await cinemaFor(A, co.id, 'INT02');
  const other = await cinemaFor(A, co.id, 'INT03');
  const mgr = await manager(A, [mine.id]);
  const list = await as(mgr, request(app).get(`${BASE}?pageSize=100`));
  expect(list.body.items.map((i) => i.id)).toEqual([mine.id]);
  expect((await as(mgr, request(app).get(`${BASE}/${other.id}`))).status).toBe(404);
  const create = await as(mgr, request(app).post(BASE)).send({
    companyId: co.id,
    code: 'INT09',
    name: 'Not allowed',
    stateId: geo.StateId,
    cityId: geo.CityId,
    addressLine1: 'Main Road',
    timeZoneId: geo.TimeZoneId,
  });
  expect(create.status).toBe(403);
  const nobody = await manager(A, []);
  expect((await as(nobody, request(app).get(BASE))).body.total).toBe(0);
});

test("operating hours round-trip through TIME(0); another tenant's cinema → 404", async () => {
  const co = await companyFor(A, 'AAAAA2222A');
  const c = await cinemaFor(A, co.id, 'INT04');
  const counter = startQueryCounter(getSequelize());
  let res;
  try {
    res = await as(A.auth, request(app).put(`${BASE}/${c.id}/operating-hours`)).send({
      rowVersion: c.rowVersion,
      items: [
        { dayOfWeek: 5, opensAt: '09:30', closesAt: '01:00' },
        { dayOfWeek: 7, isClosed: true },
      ],
    });
  } finally {
    counter.stop();
  }
  expect(res.status).toBe(200);
  // A54/R20: touching the parent is one UPDATE … OUTPUT; no read of the cinema before or after.
  const cinemaSql = counter.queries.filter((q) => /\[Cinema\]/.test(q) && !/OperatingHour/.test(q));
  expect(cinemaSql.filter((q) => q.startsWith('UPDATE'))).toHaveLength(1);
  expect(cinemaSql.find((q) => q.startsWith('UPDATE'))).toMatch(/OUTPUT INSERTED\.\[RowVersion\]/);
  expect(cinemaSql.filter((q) => q.startsWith('SELECT') && /\[RowVersion\]/.test(q))).toHaveLength(0);
  expect(res.body.rowVersion).not.toBe(c.rowVersion);
  expect(res.body.items[0]).toEqual({ dayOfWeek: 5, isClosed: false, opensAt: '09:30', closesAt: '01:00' });
  expect((await as(B.auth, request(app).get(`${BASE}/${c.id}/operating-hours`))).status).toBe(404);
});

test('R6: a brand used by a cinema cannot move company → 400 any.locked (not a 500 from FK_Cinema_Brand)', async () => {
  const co1 = await companyFor(A, 'AAAAA3333A');
  const co2 = await companyFor(A, 'AAAAA4444A');
  const brand = await as(A.auth, request(app).post('/api/admin/masters/brands')).send({
    companyId: co1.id,
    name: 'Brand R6',
    code: 'BR6',
  });
  expect(brand.status).toBe(201);
  const c = await cinemaFor(A, co1.id, 'INT10');
  const pointed = await as(A.auth, request(app).put(`${BASE}/${c.id}`)).send({
    ...Object.fromEntries(
      Object.entries(c).filter(
        ([k]) => !['id', 'isActive', 'createdAtUtc', 'updatedAtUtc', 'createdBy', 'updatedBy'].includes(k),
      ),
    ),
    brandId: brand.body.id,
  });
  expect(pointed.status).toBe(200);
  const moved = await as(A.auth, request(app).put(`/api/admin/masters/brands/${brand.body.id}`)).send({
    rowVersion: brand.body.rowVersion,
    companyId: co2.id,
    name: 'Brand R6',
    code: 'BR6',
  });
  expect(moved.status).toBe(400);
  expect(moved.body.error.details[0]).toMatchObject({ path: 'body.companyId', type: 'any.locked' });
});
