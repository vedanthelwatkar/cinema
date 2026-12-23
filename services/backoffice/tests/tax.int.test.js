'use strict';
// Tax against real SQL Server (RLS on): one draft per scope (filtered unique index → 409
// DRAFT_EXISTS), BIGINT paise round-trip as numbers, publish closes the previous version, the
// simulator computes from published rows, show tax rules append per cinema, another tenant sees
// nothing, the list query count does not grow with page size.
const request = require('supertest');
const { closeDb, getSequelize, withTransaction } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { setup, sql } = require('./intSetup');

let app;
let A;
let B;
let geo;
let cinemaId;
const as = (auth, req) => req.set('Authorization', auth);
const BASE = '/api/admin/tax';
const SLABS = [
  { fromPaise: 0, toPaise: 10500, cgstBp: 250, sgstBp: 250 },
  { fromPaise: 10501, toPaise: 11799, cgstBp: 600, sgstBp: 600 },
  { fromPaise: 11800, toPaise: null, cgstBp: 900, sgstBp: 900 },
];

beforeAll(async () => {
  ({
    app,
    tenants: [A, B],
  } = await setup(2));
  [geo] = await sql(
    `SELECT TOP 1 c.CityId, c.StateId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId
       FROM Master.City c JOIN Master.State s ON s.StateId = c.StateId WHERE c.IsActive = 1 AND s.IsActive = 1 ORDER BY c.CityId`,
  );
  const co = await as(A.auth, request(app).post('/api/admin/masters/companies')).send({
    name: 'Tax Co',
    shortName: 'Tax',
    companyType: 'PRIVATE_LIMITED',
    pan: 'TAXCO1234T',
  });
  const cinema = await as(A.auth, request(app).post('/api/admin/cinemas')).send({
    companyId: co.body.id,
    code: 'TAXC',
    name: 'Tax Cinema',
    stateId: geo.StateId,
    cityId: geo.CityId,
    addressLine1: 'Main Road',
    timeZoneId: geo.TimeZoneId,
  });
  expect(cinema.status).toBe(201);
  cinemaId = cinema.body.id;
});
afterAll(() => closeDb());

test('one draft per scope; publish; copy; publish closes the previous version', async () => {
  const d = await as(A.auth, request(app).post(`${BASE}/policies`)).send({
    scope: 'INDIA',
    name: 'India GST',
    effectiveFromUtc: '2026-04-01T00:00:00Z',
    slabs: SLABS,
  });
  expect(d.status).toBe(201);
  expect(d.body.slabs[2]).toEqual({ fromPaise: 11800, toPaise: null, cgstBp: 900, sgstBp: 900 });
  const second = await as(A.auth, request(app).post(`${BASE}/policies`)).send({
    scope: 'INDIA',
    name: 'Another',
    effectiveFromUtc: '2026-04-01T00:00:00Z',
  });
  expect(second.status).toBe(409);
  expect(second.body.error.details.reason).toBe('DRAFT_EXISTS');
  const p1 = await as(A.auth, request(app).post(`${BASE}/policies/${d.body.id}/publish`)).send({
    rowVersion: d.body.rowVersion,
  });
  expect(p1.status).toBe(200);
  const copy = await as(A.auth, request(app).post(`${BASE}/policies/${d.body.id}/copy`)).send({});
  expect(copy.body.version).toBe(2);
  const from = new Date(Date.now() + 30 * 86400000).toISOString();
  const edited = await as(A.auth, request(app).put(`${BASE}/policies/${copy.body.id}`)).send({
    rowVersion: copy.body.rowVersion,
    name: 'India GST v2',
    effectiveFromUtc: from,
    slabs: SLABS,
  });
  expect(edited.status).toBe(200);
  const p2 = await as(A.auth, request(app).post(`${BASE}/policies/${copy.body.id}/publish`)).send({
    rowVersion: edited.body.rowVersion,
  });
  expect(p2.status).toBe(200);
  const old = await as(A.auth, request(app).get(`${BASE}/policies/${d.body.id}`));
  expect(old.body.effectiveToUtc).toBe(from);
  expect((await as(B.auth, request(app).get(`${BASE}/policies/${d.body.id}`))).status).toBe(404);
});

test('state policy + show tax rule feed the simulator', async () => {
  const st = await as(A.auth, request(app).post(`${BASE}/policies`)).send({
    scope: 'STATE',
    stateId: geo.StateId,
    name: 'State charges',
    effectiveFromUtc: '2026-04-01T00:00:00Z',
    components: [{ componentType: 'SERVICE_CHARGE', amountPaise: 900, amountBasis: 'GROSS' }],
    lbet: {
      enabled: true,
      rateMode: 'FIXED',
      fixedRateBp: 850,
      method: 'INCLUSIVE',
      deductCgst: true,
      deductSgst: true,
      deductServiceCharge: true,
    },
  });
  expect(st.status).toBe(201);
  expect(
    (
      await as(A.auth, request(app).post(`${BASE}/policies/${st.body.id}/publish`)).send({
        rowVersion: st.body.rowVersion,
      })
    ).status,
  ).toBe(200);
  const rule = await as(A.auth, request(app).post(`${BASE}/show-tax-rules`)).send({
    cinemaId,
    amountPaise: 10000,
    effectiveFromUtc: '2026-04-01T00:00:00Z',
  });
  expect(rule.status).toBe(201);
  expect(rule.body.amountPaise).toBe(10000);
  const r = await as(A.auth, request(app).post(`${BASE}/simulate`)).send({
    cinemaId,
    filmType: 'OTHERS',
    sellingPricePaise: 20000,
    showAtUtc: '2026-12-20T13:30:00Z',
  });
  expect(r.status).toBe(200);
  expect(r.body.policies.india.version).toBe(1);
  expect(r.body.policies.state.name).toBe('State charges');
  expect(r.body.showTax.amountPaise).toBe(10000);
  const parts =
    r.body.gst.cgstPaise +
    r.body.gst.sgstPaise +
    r.body.components.reduce((s, c) => s + c.netPaise, 0) +
    r.body.lbet.amountPaise +
    r.body.netTicketPaise;
  expect(parts).toBe(20000);
  expect((await as(B.auth, request(app).get(`${BASE}/show-tax-rules`))).body.items).toEqual([]);

  // R12: a version can be closed (or closed earlier), never re-opened or extended.
  const inA = (q) =>
    withTransaction({ tenantId: A.id }, () =>
      getSequelize().query(q, { replacements: { id: rule.body.id, t: A.id } }),
    );
  await inA(
    "UPDATE dbo.ShowTaxRule SET EffectiveToUtc = '2027-01-01T00:00:00' WHERE TenantId = :t AND Id = :id;",
  );
  await inA(
    "UPDATE dbo.ShowTaxRule SET EffectiveToUtc = '2026-12-31T00:00:00' WHERE TenantId = :t AND Id = :id;",
  );
  await expect(
    inA('UPDATE dbo.ShowTaxRule SET EffectiveToUtc = NULL WHERE TenantId = :t AND Id = :id;'),
  ).rejects.toThrow(/re-opened or extended/);
  await expect(
    inA(
      "UPDATE dbo.ShowTaxRule SET EffectiveToUtc = '2027-06-01T00:00:00' WHERE TenantId = :t AND Id = :id;",
    ),
  ).rejects.toThrow(/re-opened or extended/);
});

test('list query count does not grow with page size', async () => {
  const counter = startQueryCounter(getSequelize());
  const small = await as(A.auth, request(app).get(`${BASE}/policies?pageSize=1`));
  const smallCount = counter.count;
  counter.reset();
  const big = await as(A.auth, request(app).get(`${BASE}/policies?pageSize=100`));
  const bigCount = counter.stop();
  expect(small.body.items).toHaveLength(1);
  expect(big.body.items.length).toBeGreaterThanOrEqual(3);
  expect(bigCount).toBe(smallCount);
});

test('MT-4: two publishes of one draft, and two show tax rules for one cinema, at once: one wins, no overlap', async () => {
  const draft = await as(B.auth, request(app).post(`${BASE}/policies`)).send({
    scope: 'INDIA',
    name: 'Race',
    effectiveFromUtc: '2026-04-01T00:00:00Z',
    slabs: SLABS,
  });
  const publish = () =>
    as(B.auth, request(app).post(`${BASE}/policies/${draft.body.id}/publish`)).send({
      rowVersion: draft.body.rowVersion,
    });
  const both = await Promise.all([publish(), publish()]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);

  const from = new Date(Date.now() + 400 * 86400000).toISOString();
  const rule = () =>
    as(A.auth, request(app).post(`${BASE}/show-tax-rules`)).send({
      cinemaId,
      amountPaise: 12000,
      effectiveFromUtc: from,
    });
  const rules = await Promise.all([rule(), rule()]);
  expect(rules.map((r) => r.status).sort()).toEqual([201, 409]);
  const [{ n }] = await withTransaction({ tenantId: A.id }, () =>
    sql(
      'SELECT COUNT(*) AS n FROM dbo.ShowTaxRule WHERE TenantId = :t AND CinemaId = :c AND EffectiveToUtc IS NULL',
      { t: A.id, c: cinemaId },
    ),
  );
  expect(n).toBe(1);
});
