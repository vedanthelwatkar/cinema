'use strict';
// Company and Brand masters plus the Company tabs (GST, contacts, documents) and the document
// download, through the real app over the fake DB: validation, refs, tenant B → 404, stale writes.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({
    Company: { UQ_Company_TenantId_Name: ['TenantId', 'Name'], UQ_Company_TenantId_Pan: ['TenantId', 'Pan'] },
    Brand: { UQ_Brand_TenantId_Code: ['TenantId', 'Code'], UQ_Brand_TenantId_Name: ['TenantId', 'Name'] },
    CompanyGst: { UQ_CompanyGst_TenantId_Gstin: ['TenantId', 'Gstin'] },
    CompanyContact: {},
    CompanyDocument: { UQ_CompanyDocument_TenantId_FilePath: ['TenantId', 'FilePath'] },
    Cinema: {},
    State: {},
    City: {},
    Currency: {},
    TimeZone: {},
  }),
);
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const {
  makeApp,
  makeEnv,
  plantUpload,
  diskPath,
  bearer,
  withPrincipal,
  ADMIN_A,
  BOX_A,
  ADMIN_B,
  MGR_A,
} = require('./helpers');

const C = '/api/admin/masters/companies';
const B = '/api/admin/masters/brands';
const as = (p, req) => req.set('Authorization', bearer(p));
const now = new Date();
const seed = (extra) => ({
  IsActive: true,
  RowVersion: Buffer.alloc(8, 1),
  CreatedAtUtc: now,
  UpdatedAtUtc: now,
  ...extra,
});

const company = (extra = {}) => ({
  name: 'Uttam Cinemas Pvt Ltd',
  shortName: 'Uttam',
  companyType: 'PRIVATE_LIMITED',
  pan: 'aapfu0939f',
  cin: 'U92130MH2010PTC123456',
  regStateId: 1,
  regCityId: 1,
  regPincode: '400053',
  ...extra,
});

let env;
let app;
beforeEach(() => {
  for (const m of Object.values(db.__models)) m.rows.length = 0;
  db.__models.State.rows.push(
    seed({ Id: 1, CountryId: 1, Name: 'Maharashtra', Code: 'MH', GstStateCode: '27', GstApplicable: true }),
    seed({ Id: 2, CountryId: 1, Name: 'Karnataka', Code: 'KA', GstStateCode: '29', GstApplicable: true }),
  );
  db.__models.City.rows.push(
    seed({ Id: 1, StateId: 1, Name: 'Mumbai' }),
    seed({ Id: 2, StateId: 2, Name: 'Bengaluru' }),
  );
  audit.mockClear();
  env = makeEnv();
  app = makeApp(env);
});

// Re-read the company's RowVersion between saves (each successful tab save bumps it).
async function rv(id) {
  return (await as(ADMIN_A, request(app).get(`${C}/${id}`))).body.rowVersion;
}

async function createCompany(p = ADMIN_A, extra = {}) {
  const res = await as(p, request(app).post(C)).send(company(extra));
  expect(res.status).toBe(201);
  return res.body;
}

describe('company master', () => {
  test('create normalises PAN, copies the registered address when commSameAsRegistered', async () => {
    const c = await createCompany();
    expect(c).toMatchObject({
      pan: 'AAPFU0939F',
      commSameAsRegistered: true,
      commStateId: 1,
      commCityId: 1,
      commPincode: '400053',
    });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 10 }),
      expect.objectContaining({ action: 'MASTER_CREATED', entity: 'Company' }),
    );
  });

  test.each([
    ['bad PAN', { pan: 'AAPF0939F' }, 'body.pan'],
    ['CIN wrong shape', { cin: 'U9213' }, 'body.cin'],
    ['LLP needs an LLPIN', { companyType: 'LLP' }, 'body.cin'],
    ['city of another state', { regCityId: 2 }, 'body.regCityId'],
    ['city without a state', { regStateId: undefined }, 'body.regStateId'],
    ['bad TAN', { tan: 'ABC' }, 'body.tan'],
  ])('%s → 400 on the field', async (_, extra, field) => {
    const res = await as(ADMIN_A, request(app).post(C)).send(company(extra));
    expect(res.status).toBe(400);
    expect(res.body.error.details.map((d) => d.path)).toContain(field);
  });

  test('an LLPIN is accepted for an LLP', async () => {
    await createCompany(ADMIN_A, { companyType: 'LLP', cin: 'AAB-1234' });
  });

  test('duplicate PAN → 409 DUPLICATE on pan; another tenant may reuse it', async () => {
    await createCompany();
    const dup = await as(ADMIN_A, request(app).post(C)).send(company({ name: 'Other' }));
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'pan' } });
    await createCompany(ADMIN_B);
  });

  test('A3.6, A22: a logo must be an uploaded md file; a replaced logo loses all its variants after commit', async () => {
    const hex = (ch) => ch.repeat(32);
    const variants = (h) => ['thumb', 'md', 'lg'].map((v) => `10/company-logo/${h}-${v}.webp`);
    const exists = (rel) => fs.existsSync(diskPath(env, rel));
    variants(hex('1')).forEach((r) => plantUpload(env, r));
    variants(hex('2')).forEach((r) => plantUpload(env, r));
    const notUploaded = await as(ADMIN_A, request(app).post(C)).send(
      company({ logoPath: `10/company-logo/${hex('3')}-md.webp` }),
    );
    expect(notUploaded.status).toBe(400);
    expect(notUploaded.body.error.details.map((d) => d.path)).toContain('body.logoPath');
    const thumb = await as(ADMIN_A, request(app).post(C)).send(
      company({ logoPath: `10/company-logo/${hex('1')}-thumb.webp` }),
    );
    expect(thumb.status).toBe(400);
    const c = await as(ADMIN_A, request(app).post(C)).send(company({ logoPath: variants(hex('1'))[1] }));
    expect(c.status).toBe(201);
    const { id, rowVersion } = c.body;
    const swapped = await as(ADMIN_A, request(app).put(`${C}/${id}`)).send({
      ...company(),
      logoPath: variants(hex('2'))[1],
      rowVersion,
    });
    expect(swapped.status).toBe(200);
    expect(variants(hex('1')).map(exists)).toEqual([false, false, false]);
    expect(variants(hex('2')).map(exists)).toEqual([true, true, true]);
    // a refused save deletes nothing
    const stale = await as(ADMIN_A, request(app).put(`${C}/${id}`)).send({
      ...company(),
      logoPath: null,
      rowVersion,
    });
    expect(stale.status).toBe(409);
    expect(variants(hex('2')).map(exists)).toEqual([true, true, true]);
  });

  test("logo must be this tenant's company-logo image: another tenant's path → 404", async () => {
    const mine = plantUpload(env, `10/company-logo/${'a'.repeat(32)}-md.webp`);
    expect((await as(ADMIN_A, request(app).post(C)).send(company({ logoPath: mine }))).status).toBe(201);
    const theirs = `20/company-logo/${'b'.repeat(32)}-md.webp`;
    const res = await as(ADMIN_A, request(app).post(C)).send(
      company({ name: 'X', pan: 'AAAAA1111A', logoPath: theirs }),
    );
    expect(res.status).toBe(404);
    const pdf = `10/company-document/${'c'.repeat(32)}.pdf`;
    expect(
      (await as(ADMIN_A, request(app).post(C)).send(company({ name: 'Y', pan: 'AAAAA2222A', logoPath: pdf })))
        .status,
    ).toBe(404);
  });

  test('tenant B cannot see or edit it (404); box office has no Masters permission (403)', async () => {
    const c = await createCompany();
    expect((await as(ADMIN_B, request(app).get(`${C}/${c.id}`))).status).toBe(404);
    expect(
      (await as(ADMIN_B, request(app).put(`${C}/${c.id}`)).send({ ...company(), rowVersion: c.rowVersion }))
        .status,
    ).toBe(404);
    expect((await as(BOX_A, request(app).get(C))).status).toBe(403);
  });
});

describe('F10: a company belongs to every cinema it operates', () => {
  // A custom role with Masters:edit held by somebody limited to one cinema.
  const restricted = (fn) =>
    withPrincipal(MGR_A, { cinemaIds: [100], permissions: { Masters: ['read', 'create', 'edit'] } }, fn);

  test('staff limited to some cinemas read it but every write is 403 and changes nothing', async () => {
    const c = await createCompany();
    const before = structuredClone(db.__models.Company.rows);
    await restricted(async () => {
      expect((await as(MGR_A, request(app).get(`${C}/${c.id}`))).status).toBe(200);
      const { rowVersion } = c;
      const refused = [
        await as(MGR_A, request(app).post(C)).send(company({ name: 'Other', pan: 'AAGCB7383J' })),
        await as(MGR_A, request(app).put(`${C}/${c.id}`)).send({ ...company({ name: 'X' }), rowVersion }),
        await as(MGR_A, request(app).post(`${C}/${c.id}/deactivate`)).send({ rowVersion }),
      ];
      expect(refused.map((r) => r.status)).toEqual([403, 403, 403]);
    });
    expect(db.__models.Company.rows).toEqual(before);
  });

  test('D105: the same for its brands', async () => {
    const c = await createCompany();
    const brand = (await as(ADMIN_A, request(app).post(B)).send({ companyId: c.id, name: 'G', code: 'G' }))
      .body;
    const before = structuredClone(db.__models.Brand.rows);
    const input = { companyId: c.id, name: 'H', code: 'H' };
    const { rowVersion } = brand;
    await restricted(async () => {
      expect((await as(MGR_A, request(app).get(`${B}/${brand.id}`))).status).toBe(200);
      const refused = [
        await as(MGR_A, request(app).post(B)).send(input),
        await as(MGR_A, request(app).put(`${B}/${brand.id}`)).send({ ...input, rowVersion }),
        await as(MGR_A, request(app).post(`${B}/${brand.id}/deactivate`)).send({ rowVersion }),
      ];
      expect(refused.map((r) => r.status)).toEqual([403, 403, 403]);
    });
    expect(db.__models.Brand.rows).toEqual(before);
  });

  test.each(['gst', 'contacts', 'documents'])('the %s tab too; a tenant-wide user may', async (tab) => {
    const c = await createCompany();
    await restricted(async () => {
      const put = await as(MGR_A, request(app).put(`${C}/${c.id}/${tab}`)).send({
        rowVersion: c.rowVersion,
        items: [],
      });
      expect(put.status).toBe(403);
      const missing = await as(MGR_A, request(app).put(`${C}/9999/${tab}`)).send({
        rowVersion: c.rowVersion,
        items: [],
      });
      expect(missing.status).toBe(404);
    });
    const ok = await as(ADMIN_A, request(app).put(`${C}/${c.id}/${tab}`)).send({
      rowVersion: await rv(c.id),
      items: [],
    });
    expect(ok.status).toBe(200);
  });
});

describe('brand master', () => {
  test('brand belongs to a company of the same tenant; colours validated', async () => {
    const c = await createCompany();
    const ok = await as(ADMIN_A, request(app).post(B)).send({
      companyId: c.id,
      name: 'Uttam Gold',
      code: 'gold',
      primaryColor: '#E10600',
    });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ companyId: c.id, code: 'GOLD' });

    const theirs = await createCompany(ADMIN_B);
    const cross = await as(ADMIN_A, request(app).post(B)).send({
      companyId: theirs.id,
      name: 'X',
      code: 'X',
    });
    expect(cross.status).toBe(400);
    expect(cross.body.error.details[0].path).toBe('body.companyId');

    const colour = await as(ADMIN_A, request(app).post(B)).send({
      companyId: c.id,
      name: 'Y',
      code: 'Y',
      primaryColor: 'red',
    });
    expect(colour.body.error.details[0].path).toBe('body.primaryColor');
    const list = await as(ADMIN_A, request(app).get(`${B}?companyId=${c.id}`));
    expect(list.body.total).toBe(1);
  });
});

describe('company GST tab', () => {
  const gst = (extra = {}) => ({
    stateId: 1,
    gstin: '27AAPFU0939F1ZV',
    registrationType: 'REGULAR',
    ...extra,
  });

  test('replace in one go, returns the new rowVersion; stale rowVersion → 409', async () => {
    const c = await createCompany();
    const tab = (await as(ADMIN_A, request(app).get(`${C}/${c.id}/gst`))).body;
    expect(tab).toEqual({ items: [], rowVersion: c.rowVersion });
    const res = await as(ADMIN_A, request(app).put(`${C}/${c.id}/gst`)).send({
      rowVersion: tab.rowVersion,
      items: [gst()],
    });
    expect(res.status).toBe(200);
    expect(res.body.items[0]).toMatchObject({ stateId: 1, gstin: '27AAPFU0939F1ZV', isActive: true });
    expect(res.body.rowVersion).not.toBe(tab.rowVersion);
    const stale = await as(ADMIN_A, request(app).put(`${C}/${c.id}/gst`)).send({
      rowVersion: tab.rowVersion,
      items: [],
    });
    expect(stale.body.error.code).toBe('STALE_WRITE');
    expect(db.__models.CompanyGst.rows).toHaveLength(1);
  });

  test.each([
    ['check digit', gst({ gstin: '27AAPFU0939F1ZW' }), 'gstin.checksum'],
    ['state prefix', gst({ stateId: 2 }), 'gstin.state'],
    ['PAN of another company', gst({ gstin: '29AAGCB7383J1Z4', stateId: 2 }), 'gstin.pan'],
    ['inactive/unknown state', gst({ stateId: 9 }), 'ref.invalid'],
  ])('%s → 400', async (_, item, type) => {
    const c = await createCompany();
    const res = await as(ADMIN_A, request(app).put(`${C}/${c.id}/gst`)).send({
      rowVersion: c.rowVersion,
      items: [item],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0]).toMatchObject({
      path: 'body.items.0.gstin'.replace('gstin', type === 'ref.invalid' ? 'stateId' : 'gstin'),
      type,
    });
  });

  test('a GSTIN twice in the list, or used by another company of the tenant → 400', async () => {
    const c = await createCompany();
    const twice = await as(ADMIN_A, request(app).put(`${C}/${c.id}/gst`)).send({
      rowVersion: c.rowVersion,
      items: [gst(), gst({ registrationType: 'SEZ' })],
    });
    expect(twice.status).toBe(400);
    await as(ADMIN_A, request(app).put(`${C}/${c.id}/gst`)).send({
      rowVersion: await rv(c.id),
      items: [gst()],
    });
    // A's PAN is changed underneath (legacy data); B now holds the PAN embedded in A's GSTIN.
    db.__models.Company.rows.find((r) => r.Id === c.id).Pan = 'AAAAA9999Z';
    const other = await createCompany(ADMIN_A, { name: 'Twin' });
    const res = await as(ADMIN_A, request(app).put(`${C}/${other.id}/gst`)).send({
      rowVersion: other.rowVersion,
      items: [gst()],
    });
    expect(res.body.error.details[0]).toMatchObject({ path: 'body.items.0.gstin', type: 'any.duplicate' });
  });

  describe('several GSTINs in one state (D144)', () => {
    const [ONE, TWO, THREE] = ['27AAPFU0939F1ZV', '27AAPFU0939F2ZU', '27AAPFU0939F3ZT'];
    const KARNATAKA = '29AAPFU0939F1ZR';
    const put = async (c, items) =>
      as(ADMIN_A, request(app).put(`${C}/${c.id}/gst`)).send({ rowVersion: await rv(c.id), items });
    const mains = (res) => Object.fromEntries(res.body.items.map((i) => [i.gstin, i.isMain]));
    const refusal = (res) => {
      expect(res.status).toBe(400);
      return res.body.error.details.map((d) => [d.path, d.type]);
    };

    test('each state has its own main; the only active one is main without being marked', async () => {
      const c = await createCompany();
      const res = await put(c, [
        gst({ gstin: ONE }),
        gst({ gstin: TWO, isMain: true }),
        gst({ gstin: KARNATAKA, stateId: 2 }),
      ]);
      expect(res.status).toBe(200);
      expect(mains(res)).toEqual({ [ONE]: false, [TWO]: true, [KARNATAKA]: true });
    });

    test('no main or two mains → 400 on the row; nothing is saved', async () => {
      const c = await createCompany();
      const other = gst({ gstin: KARNATAKA, stateId: 2 });
      expect(refusal(await put(c, [other, gst({ gstin: ONE }), gst({ gstin: TWO })]))).toEqual([
        ['body.items.1.isMain', 'any.required'],
      ]);
      const two = [gst({ gstin: ONE, isMain: true }), other, gst({ gstin: TWO, isMain: true })];
      expect(refusal(await put(c, two))).toEqual([['body.items.2.isMain', 'any.duplicate']]);
      expect(db.__models.CompanyGst.rows).toEqual([]);
    });

    test('an inactive GSTIN is never main: the one left becomes it, of two left one must be marked', async () => {
      const c = await createCompany();
      const off = gst({ gstin: ONE, isMain: true, isActive: false });
      const res = await put(c, [off, gst({ gstin: TWO })]);
      expect(mains(res)).toEqual({ [ONE]: false, [TWO]: true });
      expect(refusal(await put(c, [off, gst({ gstin: TWO }), gst({ gstin: THREE })]))).toEqual([
        ['body.items.1.isMain', 'any.required'],
      ]);
      expect(mains(await put(c, [off]))).toEqual({ [ONE]: false });
    });

    test('one that cinemas have chosen is neither removed nor deactivated; the refusal names them', async () => {
      const c = await createCompany();
      const both = [gst({ gstin: ONE, isMain: true }), gst({ gstin: TWO })];
      expect((await put(c, both)).status).toBe(200);
      const chosen = (Id, Name, extra) => ({
        Id,
        TenantId: 10,
        CompanyId: c.id,
        Name,
        GstinOverride: TWO,
        ...extra,
      });
      db.__models.Cinema.rows.push(
        chosen(1, 'Uttam Pune'),
        chosen(2, 'Uttam Andheri', { IsActive: false }),
        chosen(3, 'Typed by hand', { GstinOverride: THREE }),
        chosen(4, 'Of tenant B', { TenantId: 20 }),
      );
      const off = await put(c, [both[0], { ...both[1], isActive: false }]);
      expect(off.body.error.details).toEqual([
        { path: 'body.items.1.isActive', type: 'any.locked', message: 'chosen by Uttam Andheri, Uttam Pune' },
      ]);
      const gone = await put(c, [both[0]]);
      expect(gone.body.error.details).toEqual([
        {
          path: 'body.items',
          type: 'any.locked',
          message: `${TWO} can't be removed: chosen by Uttam Andheri, Uttam Pune`,
        },
      ]);
      expect(db.__models.CompanyGst.rows).toHaveLength(2);
      // Everything else may change: the other GSTIN goes, and the chosen one becomes main.
      expect(mains(await put(c, [both[1]]))).toEqual({ [TWO]: true });
      // Never in this list, so it stops nothing.
      db.__models.Cinema.rows.splice(0, 2);
      expect((await put(c, [])).status).toBe(200);
    });

    test('many cinemas: five are named, the rest counted', async () => {
      const c = await createCompany();
      await put(c, [gst()]);
      for (let n = 1; n <= 7; n += 1)
        db.__models.Cinema.rows.push({
          Id: n,
          TenantId: 10,
          CompanyId: c.id,
          Name: `C${n}`,
          GstinOverride: ONE,
        });
      expect((await put(c, [])).body.error.details[0].message).toMatch(
        /chosen by C1, C2, C3, C4, C5 and 2 more$/,
      );
    });
  });

  test('PAN cannot change while GST registrations exist', async () => {
    const c = await createCompany();
    const put = await as(ADMIN_A, request(app).put(`${C}/${c.id}/gst`)).send({
      rowVersion: c.rowVersion,
      items: [gst()],
    });
    const res = await as(ADMIN_A, request(app).put(`${C}/${c.id}`)).send({
      ...company({ pan: 'AAAAA1111A' }),
      rowVersion: put.body.rowVersion,
    });
    expect(res.body.error.details[0]).toMatchObject({ path: 'body.pan', type: 'any.locked' });
    const same = await as(ADMIN_A, request(app).put(`${C}/${c.id}`)).send({
      ...company({ shortName: 'U' }),
      rowVersion: await rv(c.id),
    });
    expect(same.status).toBe(200);
  });

  test('tenant B → 404 on read and write', async () => {
    const c = await createCompany();
    expect((await as(ADMIN_B, request(app).get(`${C}/${c.id}/gst`))).status).toBe(404);
    expect(
      (await as(ADMIN_B, request(app).put(`${C}/${c.id}/gst`)).send({ rowVersion: c.rowVersion, items: [] }))
        .status,
    ).toBe(404);
  });
});

describe('company contacts tab', () => {
  test('at most one primary contact', async () => {
    const c = await createCompany();
    const items = [
      { name: 'A', isPrimary: true, email: 'A@Example.com' },
      { name: 'B', isPrimary: true },
    ];
    const res = await as(ADMIN_A, request(app).put(`${C}/${c.id}/contacts`)).send({
      rowVersion: c.rowVersion,
      items,
    });
    expect(res.body.error.details[0].path).toBe('body.items.1.isPrimary');
    items[1].isPrimary = false;
    const ok = await as(ADMIN_A, request(app).put(`${C}/${c.id}/contacts`)).send({
      rowVersion: await rv(c.id),
      items,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.items[0]).toMatchObject({ name: 'A', email: 'a@example.com', isPrimary: true });
  });
});

describe('N9: what staff who only read masters see', () => {
  test('PAN and contact details are masked for them, whole for editors', async () => {
    const c = await createCompany();
    await as(ADMIN_A, request(app).put(`${C}/${c.id}/contacts`)).send({
      rowVersion: c.rowVersion,
      items: [{ name: 'Asha', email: 'asha@example.com', mobile: '9876543210', isPrimary: true }],
    });
    const one = await as(MGR_A, request(app).get(`${C}/${c.id}`));
    const list = await as(MGR_A, request(app).get(C));
    const contacts = await as(MGR_A, request(app).get(`${C}/${c.id}/contacts`));
    for (const r of [one, list, contacts]) {
      expect(r.status).toBe(200);
      expect(JSON.stringify(r.body)).not.toMatch(/AAPFU0939F|asha@|98765/);
    }
    expect(one.body.pan).toMatch(/939F$/);
    expect(contacts.body.items[0]).toMatchObject({ name: 'Asha', mobile: expect.stringMatching(/3210$/) });
    expect((await as(ADMIN_A, request(app).get(`${C}/${c.id}`))).body.pan).toBe('AAPFU0939F');
    // a hidden value that can be searched can be guessed letter by letter
    const search = async (p) => (await as(p, request(app).get(C).query({ q: 'U0939F' }))).body.items.length;
    expect([await search(MGR_A), await search(ADMIN_A)]).toEqual([0, 1]);
    const whole = await as(ADMIN_A, request(app).get(`${C}/${c.id}/contacts`));
    expect(whole.body.items[0]).toMatchObject({ email: 'asha@example.com', mobile: '9876543210' });
  });
});

describe('company documents tab and download', () => {
  const rel = (tenant, hex = 'd') => `${tenant}/company-document/${hex.repeat(32)}.pdf`;
  function plant(r) {
    const abs = diskPath(env, r);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, '%PDF-1.4 test');
    return abs;
  }
  const doc = (filePath) => ({ documentType: 'PAN', filePath, fileName: 'PAN card "scan".pdf' });

  test('attach own PDF; download is an authenticated, no-store attachment; tenant B → 404', async () => {
    const c = await createCompany();
    plant(rel(10));
    const put = await as(ADMIN_A, request(app).put(`${C}/${c.id}/documents`)).send({
      rowVersion: c.rowVersion,
      items: [doc(rel(10))],
    });
    expect(put.status).toBe(200);
    const id = put.body.items[0].id;
    const url = `${C}/${c.id}/documents/${id}/download`;
    expect((await request(app).get(url)).status).toBe(401);
    const res = await as(ADMIN_A, request(app).get(url).buffer(true));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="PAN card _scan_.pdf"/);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    // A24: a no-store PDF carries no validators that describe the file
    expect(res.headers.etag).toBeUndefined();
    expect(res.headers['last-modified']).toBeUndefined();
    expect(audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'DOCUMENT_DOWNLOADED',
        entity: 'CompanyDocument',
        entityId: id,
        after: expect.objectContaining({ companyId: c.id, documentType: 'PAN' }),
      }),
    );
    expect((await as(ADMIN_B, request(app).get(url))).status).toBe(404);
    expect((await as(ADMIN_A, request(app).get(`${C}/${c.id}/documents/999/download`))).status).toBe(404);
  });

  test('R21/A54: the files are checked on disk before the write transaction opens', async () => {
    const c = await createCompany();
    plant(rel(10, 'e'));
    const real = fs.promises.access.bind(fs.promises);
    const seen = [];
    const access = jest.spyOn(fs.promises, 'access').mockImplementation(async (...args) => {
      seen.push(db.__txns.length);
      return real(...args);
    });
    try {
      const put = await as(ADMIN_A, request(app).put(`${C}/${c.id}/documents`)).send({
        rowVersion: c.rowVersion,
        items: [doc(rel(10, 'e'))],
      });
      expect(put.status).toBe(200);
      // The company's write transaction opened after the first disk check, not around it; new files
      // are looked at once more inside it (the clean-up job may have run in between).
      expect(seen).toHaveLength(2);
      expect(seen[1]).toBeGreaterThan(seen[0]);
    } finally {
      access.mockRestore();
    }
  });

  test('A3.7: a document name with invisible or control characters → 400', async () => {
    const c = await createCompany();
    plant(rel(10));
    for (const fileName of ['PAN\u202Egpj.pdf', 'PAN\u0000.pdf']) {
      const r = await as(ADMIN_A, request(app).put(`${C}/${c.id}/documents`)).send({
        rowVersion: c.rowVersion,
        items: [{ ...doc(rel(10)), fileName }],
      });
      expect(r.status).toBe(400);
      expect(r.body.error.details.map((x) => x.path)).toContain('body.items.0.fileName');
    }
  });

  test('download needs Masters:edit: box office and a Masters:read-only manager → 403', async () => {
    const c = await createCompany();
    plant(rel(10));
    const put = await as(ADMIN_A, request(app).put(`${C}/${c.id}/documents`)).send({
      rowVersion: c.rowVersion,
      items: [doc(rel(10))],
    });
    const url = `${C}/${c.id}/documents/${put.body.items[0].id}/download`;
    expect((await as(BOX_A, request(app).get(url))).status).toBe(403);
    expect((await as(MGR_A, request(app).get(url))).status).toBe(403);
    // N8: a reader sees which documents there are, not where they are stored
    const seen = await as(MGR_A, request(app).get(`${C}/${c.id}/documents`));
    expect(seen.body.items[0]).toMatchObject({ documentType: 'PAN', filePath: null });
    expect(audit).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'DOCUMENT_DOWNLOADED' }),
    );
  });

  test("another tenant's or an image path → 404; a path never uploaded → 400; a file gone from disk → 404", async () => {
    const c = await createCompany();
    const theirs = await as(ADMIN_A, request(app).put(`${C}/${c.id}/documents`)).send({
      rowVersion: c.rowVersion,
      items: [doc(rel(20))],
    });
    expect(theirs.status).toBe(404);
    const image = await as(ADMIN_A, request(app).put(`${C}/${c.id}/documents`)).send({
      rowVersion: await rv(c.id),
      items: [doc(`10/brand/${'e'.repeat(32)}-md.webp`)],
    });
    expect(image.status).toBe(404);
    const neverUploaded = await as(ADMIN_A, request(app).put(`${C}/${c.id}/documents`)).send({
      rowVersion: await rv(c.id),
      items: [doc(rel(10, 'f'))],
    });
    expect(neverUploaded.body.error.details[0].path).toBe('body.items.0.filePath');
    const abs = plant(rel(10, 'f'));
    const put = await as(ADMIN_A, request(app).put(`${C}/${c.id}/documents`)).send({
      rowVersion: await rv(c.id),
      items: [doc(rel(10, 'f'))],
    });
    fs.unlinkSync(abs);
    const missing = await as(
      ADMIN_A,
      request(app).get(`${C}/${c.id}/documents/${put.body.items[0].id}/download`),
    );
    expect(missing.status).toBe(404);
  });

  test('a file dropped from the list is deleted after the save', async () => {
    const c = await createCompany();
    const abs = plant(rel(10));
    const put = await as(ADMIN_A, request(app).put(`${C}/${c.id}/documents`)).send({
      rowVersion: c.rowVersion,
      items: [doc(rel(10))],
    });
    expect(fs.existsSync(abs)).toBe(true);
    const cleared = await as(ADMIN_A, request(app).put(`${C}/${c.id}/documents`)).send({
      rowVersion: put.body.rowVersion,
      items: [],
    });
    expect(cleared.status).toBe(200);
    expect(fs.existsSync(abs)).toBe(false);
  });

  test('a document attached to another company of the tenant cannot be re-attached', async () => {
    plant(rel(10));
    const a = await createCompany();
    const b = await createCompany(ADMIN_A, { name: 'B', pan: 'AAAAA1111A' });
    await as(ADMIN_A, request(app).put(`${C}/${a.id}/documents`)).send({
      rowVersion: a.rowVersion,
      items: [doc(rel(10))],
    });
    const res = await as(ADMIN_A, request(app).put(`${C}/${b.id}/documents`)).send({
      rowVersion: b.rowVersion,
      items: [doc(rel(10))],
    });
    expect(res.body.error.details[0]).toMatchObject({ path: 'body.items.0.filePath', type: 'any.duplicate' });
  });
});

describe('review fixes: in-use rules', () => {
  const cinemaRow = (extra) => seed({ TenantId: 10, Code: 'X', Name: 'X', ...extra });

  test('a brand used by a cinema cannot move to another company', async () => {
    const a = await createCompany();
    const b = await createCompany(ADMIN_A, { name: 'B', pan: 'AAAAA1111A' });
    const brand = (await as(ADMIN_A, request(app).post(B)).send({ companyId: a.id, name: 'G', code: 'G' }))
      .body;
    db.__models.Cinema.rows.push(cinemaRow({ Id: 1, CompanyId: a.id, BrandId: brand.id }));
    const res = await as(ADMIN_A, request(app).put(`${B}/${brand.id}`)).send({
      companyId: b.id,
      name: 'G',
      code: 'G',
      rowVersion: brand.rowVersion,
    });
    expect(res.body.error.details[0]).toMatchObject({ path: 'body.companyId', type: 'any.locked' });
  });

  test('PAN is locked while a cinema GSTIN override uses it', async () => {
    const c = await createCompany();
    db.__models.Cinema.rows.push(cinemaRow({ Id: 1, CompanyId: c.id, GstinOverride: '27AAPFU0939F1ZV' }));
    const res = await as(ADMIN_A, request(app).put(`${C}/${c.id}`)).send({
      ...company({ pan: 'AAAAA1111A' }),
      rowVersion: c.rowVersion,
    });
    expect(res.body.error.details[0]).toMatchObject({ path: 'body.pan', type: 'any.locked' });
  });

  test('deactivating a company with an active brand or cinema → 409 IN_USE', async () => {
    const c = await createCompany();
    await as(ADMIN_A, request(app).post(B)).send({ companyId: c.id, name: 'G', code: 'G' });
    const res = await as(ADMIN_A, request(app).post(`${C}/${c.id}/deactivate`)).send({
      rowVersion: c.rowVersion,
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'IN_USE', usedBy: 'brand' },
    });
  });

  test("a brand can't be reactivated while its company is inactive → 409 REF_INACTIVE", async () => {
    const c = await createCompany();
    const b = (await as(ADMIN_A, request(app).post(B)).send({ companyId: c.id, name: 'R', code: 'R' })).body;
    const off = await as(ADMIN_A, request(app).post(`${B}/${b.id}/deactivate`)).send({
      rowVersion: b.rowVersion,
    });
    expect(off.status).toBe(200);
    const coOff = await as(ADMIN_A, request(app).post(`${C}/${c.id}/deactivate`)).send({
      rowVersion: c.rowVersion,
    });
    expect(coOff.status).toBe(200);
    const back = await as(ADMIN_A, request(app).post(`${B}/${b.id}/activate`)).send({
      rowVersion: off.body.rowVersion,
    });
    expect(back.status).toBe(409);
    expect(back.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'REF_INACTIVE', field: 'companyId' },
    });
    const coOn = await as(ADMIN_A, request(app).post(`${C}/${c.id}/activate`)).send({
      rowVersion: coOff.body.rowVersion,
    });
    expect(coOn.status).toBe(200);
    const ok = await as(ADMIN_A, request(app).post(`${B}/${b.id}/activate`)).send({
      rowVersion: off.body.rowVersion,
    });
    expect(ok.status).toBe(200);
  });

  test('GST: a state where GST does not apply → 400; a retired state is kept for an unchanged row', async () => {
    const c = await createCompany();
    db.__models.State.rows.push(seed({ Id: 3, Name: 'Nowhere', GstStateCode: '97', GstApplicable: false }));
    const na = await as(ADMIN_A, request(app).put(`${C}/${c.id}/gst`)).send({
      rowVersion: c.rowVersion,
      items: [{ stateId: 3, gstin: '27AAPFU0939F1ZV', registrationType: 'REGULAR' }],
    });
    expect(na.body.error.details[0].type).toBe('gst.notApplicable');
    const item = { stateId: 1, gstin: '27AAPFU0939F1ZV', registrationType: 'REGULAR' };
    const ok = await as(ADMIN_A, request(app).put(`${C}/${c.id}/gst`)).send({
      rowVersion: await rv(c.id),
      items: [item],
    });
    expect(ok.status).toBe(200);
    db.__models.State.rows.find((r) => r.Id === 1).IsActive = false;
    const again = await as(ADMIN_A, request(app).put(`${C}/${c.id}/gst`)).send({
      rowVersion: ok.body.rowVersion,
      items: [{ ...item, registrationType: 'SEZ' }],
    });
    expect(again.status).toBe(200);
  });

  test('names with invisible characters → 400', async () => {
    const res = await as(ADMIN_A, request(app).post(C)).send(company({ name: 'Uttam\u200b' }));
    expect(res.body.error.details[0].path).toBe('body.name');
  });

  test('tenant B → 404 on the contacts and documents tabs', async () => {
    const c = await createCompany();
    for (const tab of ['contacts', 'documents']) {
      expect((await as(ADMIN_B, request(app).get(`${C}/${c.id}/${tab}`))).status).toBe(404);
      const put = await as(ADMIN_B, request(app).put(`${C}/${c.id}/${tab}`)).send({
        rowVersion: c.rowVersion,
        items: [],
      });
      expect(put.status).toBe(404);
    }
  });
});
