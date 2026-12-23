'use strict';
// F1 against real SQL Server (RCSI on): "deactivate area" and "create cinema using that area"
// race on two connections, in both orders, and never leave an active cinema on an inactive area.
// Gates pause one transaction mid-way so the interleaving is deterministic.
const Joi = require('joi');
const request = require('supertest');
const { closeDb, withSystemContext } = require('@cbp/db');
const { setup, sql } = require('./intSetup');
const { TENANT_MASTERS } = require('../src/masters/tenantMasters');
const { CINEMA } = require('../src/masters/cinemaMasters');
const { createMasterService } = require('../src/masters/createMasterService');

const AREA = TENANT_MASTERS.find((m) => m.key === 'areas');
let app;
let A;
let ctx;
let geo;
let companyId;

beforeAll(async () => {
  ({
    app,
    tenants: [A],
  } = await setup(1));
  ctx = { tenantId: A.id, userId: A.adminId, cinemaIds: null, requestId: 'lock-test' };
  [geo] = await sql(
    `SELECT TOP 1 c.CityId, c.StateId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId
       FROM Master.City c WHERE c.IsActive = 1 ORDER BY c.CityId`,
  );
  const co = await request(app)
    .post('/api/admin/masters/companies')
    .set('Authorization', A.auth)
    .send({ name: 'Lock Co', shortName: 'Lock', companyType: 'PRIVATE_LIMITED', pan: 'LOCKP1234L' });
  expect(co.status).toBe(201);
  companyId = co.body.id;
});
afterAll(() => closeDb());

/** A gate: `reached` resolves when a transaction gets there; it then waits for open(). */
function gate() {
  let reach;
  let release;
  const reached = new Promise((r) => {
    reach = r;
  });
  const opened = new Promise((r) => {
    release = r;
  });
  return { reached, open: release, pass: async () => (reach(), opened) };
}
const settled = (p) => {
  const s = { done: false };
  p.then(
    () => (s.done = true),
    () => (s.done = true),
  );
  return s;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function newArea(code) {
  const res = await request(app)
    .post('/api/admin/masters/areas')
    .set('Authorization', A.auth)
    .send({ name: `Area ${code}`, code });
  expect(res.status).toBe(201);
  return res.body;
}
function cinemaInput(areaId, code) {
  const { value, error } = Joi.object(CINEMA.schemas.create.body).validate({
    companyId,
    areaId,
    code,
    name: `Cinema ${code}`,
    stateId: geo.StateId,
    cityId: geo.CityId,
    addressLine1: 'Main Road',
    timeZoneId: geo.TimeZoneId,
  });
  if (error) throw error;
  return value;
}
// Read the end state outside any request: RLS hides tenant rows without a session context
// (fail closed), so the check runs under the audited system bypass.
const state = (areaId, code) =>
  withSystemContext('test:lock-state', async () => {
    const [a] = await sql('SELECT IsActive FROM dbo.Area WHERE TenantId = :t AND Id = :id', {
      t: A.id,
      id: areaId,
    });
    const c = await sql('SELECT IsActive FROM dbo.Cinema WHERE TenantId = :t AND Code = :code', {
      t: A.id,
      code,
    });
    return { area: Boolean(a.IsActive), cinemas: c.map((r) => Boolean(r.IsActive)) };
  });

test('create cinema first (holds the area), deactivate waits, then sees it → 409 IN_USE', async () => {
  const area = await newArea('LKA1');
  const g = gate();
  const cinemas = createMasterService({
    ...CINEMA,
    beforeWrite: async (...a) => {
      await CINEMA.beforeWrite(...a);
      await g.pass();
    },
  });
  const areas = createMasterService(AREA);

  const create = cinemas.create(ctx, cinemaInput(area.id, 'LKC1'));
  await g.reached;
  const deact = areas.setActive(ctx, area.id, { rowVersion: area.rowVersion }, false);
  const d = settled(deact);
  await wait(700);
  expect(d.done).toBe(false); // blocked on the HOLDLOCK the create still holds
  g.open();

  await expect(create).resolves.toMatchObject({ areaId: area.id });
  await expect(deact).rejects.toMatchObject({ status: 409, details: { reason: 'IN_USE' } });
  expect(await state(area.id, 'LKC1')).toEqual({ area: true, cinemas: [true] });
});

test('deactivate first (X lock after CAS), create waits, then sees it inactive → 400', async () => {
  const area = await newArea('LKA2');
  const g = gate();
  const areas = createMasterService({ ...AREA, lockedChecks: () => g.pass() });
  const cinemas = createMasterService(CINEMA);

  const deact = areas.setActive(ctx, area.id, { rowVersion: area.rowVersion }, false);
  await g.reached;
  const create = cinemas.create(ctx, cinemaInput(area.id, 'LKC2'));
  const c = settled(create);
  await wait(700);
  expect(c.done).toBe(false); // the HOLDLOCK read of the area waits for the deactivation
  g.open();

  await expect(deact).resolves.toMatchObject({ isActive: false });
  await expect(create).rejects.toMatchObject({
    status: 400,
    details: [expect.objectContaining({ path: 'body.areaId', type: 'ref.invalid' })],
  });
  expect(await state(area.id, 'LKC2')).toEqual({ area: false, cinemas: [] });
});
