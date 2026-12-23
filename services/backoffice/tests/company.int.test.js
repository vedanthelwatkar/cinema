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
let platform;
const C = '/api/admin/masters/companies';
const as = (t, req) => req.set('Authorization', t.auth);

beforeAll(async () => {
  ({
    app,
    env,
    platform,
    tenants: [A, B, D],
  } = await setup(3));
  [mh] = await sql("SELECT TOP 1 StateId AS Id FROM Master.State WHERE GSTStateCode = '27'");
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
