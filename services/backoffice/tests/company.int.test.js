'use strict';
// Company / Brand / Company tabs against real SQL Server (RLS on): the GSTIN rules, a refused
// tab save rolls back the rowVersion bump, the document download, and tenant B → 404.
const fs = require('fs');
const path = require('path');
const { diskPath } = require('./helpers');
const request = require('supertest');
const { closeDb, withSystemContext } = require('@cbp/db');
const { setup, sql } = require('./intSetup');

let app;
let env;
let A;
let B;
let mh;
let D; // its own tenant: the PAN and GSTIN below are taken in A
let E; // and one for the tests of several GSTINs
let platform;
const C = '/api/admin/masters/companies';
const as = (t, req) => req.set('Authorization', t.auth);

beforeAll(async () => {
  ({
    app,
    env,
    platform,
    tenants: [A, B, D, E],
  } = await setup(4));
  [mh] = await sql(
    `SELECT TOP 1 s.StateId AS Id, c.CityId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId
       FROM Master.State s JOIN Master.City c ON c.StateId = s.StateId AND c.IsActive = 1 WHERE s.GSTStateCode = '27' ORDER BY c.CityId`,
  );
});
afterAll(() => closeDb());

async function company(t, extra = {}) {
  const res = await as(t, request(app).post(C)).send({
    name: `Co ${t.code}`,
    shortName: 'Co',
    companyType: 'PRIVATE_LIMITED',
    pan: 'AAPFU0939F',
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body;
}

test('GST tab: valid GSTIN saved; a refused save rolls back the rowVersion bump; tenant B → 404', async () => {
  const c = await company(A);
  const badSave = await as(A, request(app).put(`${C}/${c.id}/gst`)).send({
    rowVersion: c.rowVersion,
    items: [{ stateId: mh.Id, gstin: '27AAPFU0939F1ZW', registrationType: 'REGULAR' }],
  });
  expect(badSave.status).toBe(400);
  const ok = await as(A, request(app).put(`${C}/${c.id}/gst`)).send({
    rowVersion: c.rowVersion, // still current: the failed save rolled back
    items: [{ stateId: mh.Id, gstin: '27AAPFU0939F1ZV', registrationType: 'REGULAR' }],
  });
  expect(ok.status).toBe(200);
  expect((await as(B, request(app).get(`${C}/${c.id}/gst`))).status).toBe(404);
  // RLS fails closed outside a tenant context: count under an explicit system context.
  const rows = await withSystemContext('test:company-gst-count', () =>
    sql('SELECT COUNT(*) AS n FROM dbo.CompanyGst WHERE TenantId = :t AND CompanyId = :id', {
      t: A.id,
      id: c.id,
    }),
  );
  expect(rows[0].n).toBe(1);
});

describe('several GSTINs in one state (D144)', () => {
  const [ONE, TWO] = ['27AAPFU0939F1ZV', '27AAPFU0939F2ZU'];
  const row = (gstin, extra) => ({ stateId: mh.Id, gstin, registrationType: 'REGULAR', ...extra });
  const save = (t, c, items) =>
    as(t, request(app).put(`${C}/${c.id}/gst`)).send({ rowVersion: c.rowVersion, items });
  const inDb = (t, c) =>
    withSystemContext('test:company-gst-rows', () =>
      sql(
        'SELECT Gstin, IsMain, IsActive FROM dbo.CompanyGst WHERE TenantId = :t AND CompanyId = :id ORDER BY Id',
        {
          t: t.id,
          id: c.id,
        },
      ),
    );
  /** Straight into the table, past every check of the service. */
  const insertMain = (c, gstin) =>
    withSystemContext('test:company-gst-insert', () =>
      sql(
        `INSERT INTO dbo.CompanyGst (TenantId, CompanyId, StateId, Gstin, RegistrationType, IsMain) OUTPUT INSERTED.Id
         VALUES (:t, :id, :stateId, :gstin, 'REGULAR', 1)`,
        { t: E.id, id: c.id, stateId: mh.Id, gstin },
      ),
    );
  const MAIN_INDEX = /UQ_CompanyGst_TenantId_CompanyId_StateId_Main/;
  let c;
  beforeEach(async () => {
    c = await company(E, { name: `Gst ${(n += 1)}`, pan: 'AAPFU0939F' });
  });
  // The next test's company has the same PAN and GSTINs.
  afterEach(() =>
    withSystemContext('test:company-gst-clear', async () => {
      const at = { t: E.id, id: c.id };
      await sql('DELETE FROM dbo.CompanyGst OUTPUT DELETED.Id WHERE TenantId = :t AND CompanyId = :id', at);
      await sql('DELETE FROM dbo.Cinema OUTPUT DELETED.Id WHERE TenantId = :t AND CompanyId = :id', at);
      await sql('DELETE FROM dbo.Company OUTPUT DELETED.Id WHERE TenantId = :t AND Id = :id', at);
    }),
  );
  let n = 0;

  test('saved with one main; one alone is main by itself', async () => {
    const alone = await save(E, c, [row(ONE)]);
    expect([alone.status, alone.body.items[0].isMain]).toEqual([200, true]);
    c.rowVersion = alone.body.rowVersion;
    const both = await save(E, c, [row(ONE), row(TWO, { isMain: true })]);
    expect(both.status).toBe(200);
    expect(await inDb(E, c)).toEqual([
      { Gstin: ONE, IsMain: false, IsActive: true },
      { Gstin: TWO, IsMain: true, IsActive: true },
    ]);
  });

  test('two mains: refused by the service and, past it, by the database', async () => {
    const res = await save(E, c, [row(ONE, { isMain: true }), row(TWO, { isMain: true })]);
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toBe('body.items.1.isMain');
    await insertMain(c, ONE);
    await expect(insertMain(c, TWO)).rejects.toMatchObject({
      parent: { message: expect.stringMatching(MAIN_INDEX) },
    });
    expect(await inDb(E, c)).toHaveLength(1);
  });

  test('two people at the same moment: one save wins; past the service, one row', async () => {
    const saves = await Promise.all([
      save(E, c, [row(ONE, { isMain: true }), row(TWO)]),
      save(E, c, [row(ONE), row(TWO, { isMain: true })]),
    ]);
    expect(saves.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await inDb(E, c)).filter((r) => r.IsMain)).toHaveLength(1);
    c.rowVersion = saves.find((r) => r.status === 200).body.rowVersion;
    expect((await save(E, c, [])).status).toBe(200);
    const rows = await Promise.allSettled([insertMain(c, ONE), insertMain(c, TWO)]);
    expect(rows.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await inDb(E, c)).toHaveLength(1);
  });

  describe('chosen by a cinema', () => {
    const CINEMAS = '/api/admin/cinemas';
    const body = (extra) => ({
      companyId: c.id,
      code: `G${n}`,
      name: `Gst cinema ${n}`,
      stateId: mh.Id,
      cityId: mh.CityId,
      addressLine1: 'Main Road',
      timeZoneId: mh.TimeZoneId,
      ...extra,
    });
    const open = (t, extra) => as(t, request(app).post(CINEMAS)).send(body(extra));

    test('it can’t be removed, and the cinema is named; once the choice is gone it can', async () => {
      const saved = await save(E, c, [row(ONE, { isMain: true }), row(TWO)]);
      c.rowVersion = saved.body.rowVersion;
      const cinema = await open(E, { gstinOverride: TWO });
      expect(cinema.status).toBe(201);
      const refused = await save(E, c, [row(ONE)]);
      expect(refused.status).toBe(400);
      expect(refused.body.error.details[0].message).toContain(`Gst cinema ${n}`);
      const cleared = await as(E, request(app).put(`${CINEMAS}/${cinema.body.id}`)).send({
        ...body(),
        rowVersion: cinema.body.rowVersion,
      });
      expect([cleared.status, cleared.body.gstinOverride]).toEqual([200, null]);
      expect((await save(E, c, [row(ONE)])).status).toBe(200);
    });

    test('chosen and removed at the same moment: never a cinema with a GSTIN that is gone', async () => {
      for (let round = 0; round < 4; round += 1) {
        const saved = await save(E, c, [row(ONE, { isMain: true }), row(TWO)]);
        expect(saved.status).toBe(200);
        c.rowVersion = saved.body.rowVersion;
        const code = `G${n}R${round}`;
        const [cinema, removed] = await Promise.all([
          open(E, { code, name: `Gst cinema ${code}`, gstinOverride: TWO }),
          save(E, c, [row(ONE)]),
        ]);
        expect([
          [201, 400],
          [400, 200],
        ]).toContainEqual([cinema.status, removed.status]);
        if (removed.status === 200) c.rowVersion = removed.body.rowVersion;
        else {
          const done = await as(E, request(app).put(`${CINEMAS}/${cinema.body.id}`)).send({
            ...body({ code, name: `Gst cinema ${code}` }),
            rowVersion: cinema.body.rowVersion,
          });
          expect(done.status).toBe(200);
        }
      }
    });

    test('another company or tenant can neither see nor use it', async () => {
      const saved = await save(E, c, [row(ONE)]);
      expect(saved.status).toBe(200);
      const other = await company(E, { name: `Other ${n}`, pan: 'AAAAA5555A' });
      const theirs = await open(E, { companyId: other.id, gstinOverride: ONE });
      expect([theirs.status, theirs.body.error.details[0].type]).toEqual([400, 'gstin.pan']);
      expect((await as(B, request(app).get(`${C}/${c.id}/gst`))).status).toBe(404);
      expect((await save(B, c, [])).status).toBe(404);
      // B has a company with the same PAN, but has not listed this GSTIN.
      const twin = await company(B, { name: 'Same PAN' });
      const used = await open(B, { companyId: twin.id, gstinOverride: ONE });
      expect([used.status, used.body.error.details[0].type]).toEqual([400, 'ref.invalid']);
    });
  });
});

test('documents: own PDF attached and downloaded; tenant B → 404 on the download', async () => {
  const c = await company(A, { name: 'Docs Co', pan: 'AAAAA1111A' });
  const rel = `${A.id}/company-document/${'a'.repeat(32)}.pdf`;
  const abs = diskPath(env, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, '%PDF-1.4 int');
  const put = await as(A, request(app).put(`${C}/${c.id}/documents`)).send({
    rowVersion: c.rowVersion,
    items: [{ documentType: 'PAN', filePath: rel, fileName: 'pan.pdf' }],
  });
  expect(put.status).toBe(200);
  const url = `${C}/${c.id}/documents/${put.body.items[0].id}/download`;
  const res = await as(A, request(app).get(url));
  expect(res.status).toBe(200);
  expect(res.headers['content-type']).toBe('application/pdf');
  expect((await as(B, request(app).get(url))).status).toBe(404);
});

test('brand refs a same-tenant company only', async () => {
  const theirs = await company(B, { name: 'Their Co', pan: 'AAAAA2222A' });
  const res = await as(A, request(app).post('/api/admin/masters/brands')).send({
    companyId: theirs.id,
    name: 'X',
    code: 'X',
  });
  expect(res.status).toBe(400);
});

test('D100: a shared city or GST code that companies use cannot change under them', async () => {
  const P = '/api/admin/platform/masters';
  const asPlatform = (req) => req.set('Authorization', platform);
  const add = async (path, body) => {
    const res = await asPlatform(request(app).post(`${P}/${path}`)).send(body);
    expect(res.status).toBe(201);
    return res.body;
  };
  const save = (path, row, change) =>
    asPlatform(request(app).put(`${P}/${path}/${row.id}`)).send(
      Object.fromEntries(
        Object.entries({ ...row, ...change }).filter(
          ([k]) => !['id', 'isActive', 'createdAtUtc', 'updatedAtUtc'].includes(k),
        ),
      ),
    );
  const other = (
    await sql('SELECT TOP 1 StateId AS Id FROM Master.State WHERE StateId <> :id', { id: mh.Id })
  )[0];
  const city = await add('cities', { stateId: mh.Id, name: `In use ${D.code}` });
  const c = await company(D, { name: `Moves ${D.code}`, regStateId: mh.Id, regCityId: city.id });
  const moved = await save('cities', city, { stateId: other.Id });
  expect(moved.status).toBe(400);
  expect(moved.body.error.details[0]).toMatchObject({ path: 'body.stateId', type: 'any.locked' });

  const gst = await as(D, request(app).put(`${C}/${c.id}/gst`)).send({
    rowVersion: c.rowVersion,
    items: [{ stateId: mh.Id, gstin: '27AAPFU0939F1ZV', registrationType: 'REGULAR' }],
  });
  expect(gst.status).toBe(200);
  const state = (await asPlatform(request(app).get(`${P}/states/${mh.Id}`))).body;
  const cleared = await save('states', state, { gstStateCode: null });
  expect(cleared.status).toBe(400);
  expect(cleared.body.error.details[0]).toMatchObject({ path: 'body.gstStateCode', type: 'any.locked' });
  expect((await save('states', state, {})).status).toBe(200); // nothing changed: still saveable

  // Two saves of one new city at the same moment: one wins.
  const name = `Twice ${D.code}`;
  const both = await Promise.all(
    [1, 2].map(() => asPlatform(request(app).post(`${P}/cities`)).send({ stateId: mh.Id, name })),
  );
  expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
});
