'use strict';
// Cinema master + operating hours through the real app over the fake DB: field rules, refs,
// tenant B → 404, and cinema scope (UserCinema): restricted staff see only their cinemas
// (others 404) and can't create; a user with no cinemas and no tenant-wide role sees nothing.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({
    Cinema: {
      UQ_Cinema_TenantId_Code: ['TenantId', 'Code'],
      UQ_Cinema_TenantId_Name: ['TenantId', 'Name'],
    },
    CinemaOperatingHours: {
      UQ_CinemaOperatingHours_TenantId_CinemaId_DayOfWeek: ['TenantId', 'CinemaId', 'DayOfWeek'],
    },
    Company: {},
    CompanyGst: {},
    Brand: {},
    CinemaType: {},
    CinemaBusinessHours: {},
    CinemaTier: {},
    CinemaGrade: {},
    Area: {},
    CinemaTerritory: {},
    Territory: {},
    State: {},
    City: {},
    TimeZone: {},
    Currency: {},
    TenantSetting: {},
    Screen: {},
    ScreenLayout: {},
    SeatCategory: {},
    Seat: {},
    SeatChannelRule: {},
    HouseSeatReleaseRule: {},
    Show: {},
  }),
);
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const {
  makeApp,
  bearer,
  overridePrincipal,
  withPrincipal,
  ADMIN_A,
  ADMIN_B,
  BOX_A,
  MGR_A,
} = require('./helpers');

const BASE = '/api/admin/cinemas';
const as = (p, req) => req.set('Authorization', bearer(p));
const now = new Date();
const seed = (extra) => ({
  IsActive: true,
  RowVersion: Buffer.alloc(8, 1),
  CreatedAtUtc: now,
  UpdatedAtUtc: now,
  ...extra,
});

const cinema = (extra = {}) => ({
  companyId: 1,
  brandId: 1,
  code: 'mum01',
  name: 'Uttam Andheri',
  stateId: 1,
  cityId: 1,
  addressLine1: 'Link Road',
  timeZoneId: 1,
  latitude: 19.1368,
  longitude: 72.8277,
  ...extra,
});

let app;
let restoreMgr;
beforeEach(() => {
  for (const m of Object.values(db.__models)) m.rows.length = 0;
  const M = db.__models;
  M.State.rows.push(
    seed({ Id: 1, Name: 'Maharashtra', GstStateCode: '27' }),
    seed({ Id: 2, Name: 'Karnataka', GstStateCode: '29' }),
  );
  M.City.rows.push(
    seed({ Id: 1, StateId: 1, Name: 'Mumbai' }),
    seed({ Id: 2, StateId: 2, Name: 'Bengaluru' }),
  );
  M.TimeZone.rows.push(seed({ Id: 1, IanaName: 'Asia/Kolkata' }));
  M.Company.rows.push(
    seed({ Id: 1, TenantId: 10, Name: 'Uttam', Pan: 'AAPFU0939F' }),
    seed({ Id: 2, TenantId: 10, Name: 'Other', Pan: 'AAAAA1111A' }),
    seed({ Id: 3, TenantId: 10, Name: 'Closed', Pan: 'AAAAA2222A', IsActive: false }),
    seed({ Id: 9, TenantId: 20, Name: 'B Co', Pan: 'AAPFU0939F' }),
  );
  const gst = (Id, Gstin, extra) =>
    seed({ Id, TenantId: 10, CompanyId: 1, StateId: 1, Gstin, IsMain: false, ...extra });
  M.CompanyGst.rows.push(
    gst(1, '27AAPFU0939F1ZV', { IsMain: true }),
    gst(2, '27AAPFU0939F2ZU'),
    gst(3, '27AAPFU0939F3ZT', { IsActive: false }),
    gst(4, '27AAPFU0939F4ZS', { TenantId: 20, CompanyId: 9 }),
  );
  M.Brand.rows.push(
    seed({ Id: 1, TenantId: 10, CompanyId: 1, Name: 'Uttam Gold', Code: 'GOLD' }),
    seed({ Id: 2, TenantId: 10, CompanyId: 2, Name: 'Other Brand', Code: 'OTH' }),
  );
  M.CinemaType.rows.push(seed({ Id: 1, TenantId: 20, Name: 'B type', Code: 'T' }));
  M.CinemaBusinessHours.rows.push(
    seed({ Id: 1, Name: 'Midnight', Code: 'BH0000', BusinessDayStartTime: '00:00:00' }),
    seed({ Id: 2, Name: 'Six', Code: 'BH0600', BusinessDayStartTime: '06:00:00' }),
    seed({ Id: 3, Name: 'Three', Code: 'BH0300', BusinessDayStartTime: '03:00:00' }),
    seed({ Id: 5, Name: 'Five', Code: 'BH0500', BusinessDayStartTime: '05:00:00' }),
    seed({ Id: 7, Name: 'Retired', Code: 'BH0700', BusinessDayStartTime: '07:00:00', IsActive: false }),
  );
  M.TenantSetting.rows.push({ Id: 1, TenantId: 10, Key: 'BUSINESS_DAY_START_HOUR', Value: '5' });
  restoreMgr = overridePrincipal(MGR_A, { cinemaIds: [] });
  app = makeApp();
});
afterEach(() => restoreMgr());

async function create(extra, p = ADMIN_A) {
  const res = await as(p, request(app).post(BASE)).send(cinema(extra));
  expect(res.status).toBe(201);
  return res.body;
}

test('readers of other modules see cinemas without tax, licence and contact details, and only their own', async () => {
  const secret = {
    gstinOverride: '27AAPFU0939F1ZV',
    fssaiNumber: '12345678901234',
    fssaiExpiresOn: '2030-01-01',
    phone: '022 1234567',
    alternatePhone: '022 7654321',
    email: 'site@a.test',
    remarks: 'rent due',
  };
  const { id } = await create(secret);
  const hidden = Object.fromEntries(Object.keys(secret).map((k) => [k, null]));
  const get = (path) => as(ADMIN_A, request(app).get(`${BASE}${path}`));
  for (const module of ['Screens', 'Schedules', 'Movies', 'Tax', 'Users'])
    await withPrincipal(ADMIN_A, { permissions: { [module]: ['read'] } }, async () => {
      expect((await get(`/${id}`)).body).toMatchObject({ name: 'Uttam Andheri', stateId: 1, ...hidden });
      expect((await get('')).body.items[0]).toMatchObject(hidden);
      for (const sub of ['operating-hours', 'seat-channel-rules', 'house-release-rules'])
        expect((await get(`/${id}/${sub}`)).status).toBe(403);
    });
  expect((await get(`/${id}`)).body).toMatchObject(secret);
  await withPrincipal(ADMIN_A, { permissions: { Schedules: ['read'] }, cinemaIds: [999] }, async () => {
    expect((await get('')).body.total).toBe(0);
    expect((await get(`/${id}`)).status).toBe(404);
  });
  await withPrincipal(ADMIN_A, { permissions: { Bookings: ['read'] } }, async () =>
    expect((await get('')).status).toBe(403),
  );
});

describe('cinema master', () => {
  test('create: code upper-cased; business-day start from TenantSetting; decimals round-trip', async () => {
    const c = await create();
    expect(c).toMatchObject({
      code: 'MUM01',
      businessHoursId: 5,
      businessDayStartHour: 5,
      latitude: 19.1368,
      companyId: 1,
    });
  });

  test('D102: the day starts with the picked business hours; an hour sent by the client is ignored', async () => {
    const c = await create({ businessHoursId: 1, businessDayStartHour: 9 });
    expect(c).toMatchObject({ businessHoursId: 1, businessDayStartHour: 0 });
    for (const businessHoursId of [7, 99]) {
      const bad = await as(ADMIN_A, request(app).post(BASE)).send(
        cinema({ code: 'X', name: 'X', businessHoursId }),
      );
      expect(bad.status).toBe(400);
      expect(bad.body.error.details[0].path).toBe('body.businessHoursId');
    }
    db.__models.City.rows.push(seed({ Id: 3, StateId: 1, Name: 'Thane' }));
    const b = await as(ADMIN_B, request(app).post(BASE)).send(cinema({ companyId: 9, brandId: null }));
    expect(b.status).toBe(201);
    expect(b.body).toMatchObject({ businessHoursId: 2, businessDayStartHour: 6 });
  });

  test('D102: no business hours start at the company’s default hour → 400 asking to choose', async () => {
    db.__models.TenantSetting.rows[0].Value = '7'; // only a retired row starts at 7
    const res = await as(ADMIN_A, request(app).post(BASE)).send(cinema());
    expect(res.status).toBe(400);
    expect(res.body.error.details[0]).toMatchObject({ path: 'body.businessHoursId', type: 'any.required' });
  });

  test('D102: a cinema keeps business hours retired since; picking others moves its day', async () => {
    const c = await create({ businessHoursId: 3 });
    db.__models.CinemaBusinessHours.rows.find((h) => h.Id === 3).IsActive = false;
    const put = (extra, rowVersion) =>
      as(ADMIN_A, request(app).put(`${BASE}/${c.id}`)).send({ ...cinema(extra), rowVersion });
    const kept = await put({ businessHoursId: 3 }, c.rowVersion);
    expect(kept.body).toMatchObject({ businessHoursId: 3, businessDayStartHour: 3 });
    const moved = await put({ businessHoursId: 2 }, kept.body.rowVersion);
    expect(moved.body).toMatchObject({ businessHoursId: 2, businessDayStartHour: 6 });
  });

  test.each([
    ['city of another state', { cityId: 2 }, 'body.cityId'],
    ['brand of another company', { brandId: 2 }, 'body.brandId'],
    ['inactive company', { companyId: 3, brandId: null }, 'body.companyId'],
    ["another tenant's company", { companyId: 9, brandId: null }, 'body.companyId'],
    ["another tenant's cinema type", { cinemaTypeId: 1 }, 'body.cinemaTypeId'],
    ['latitude out of range', { latitude: 91 }, 'body.latitude'],
    ['missing time zone', { timeZoneId: undefined }, 'body.timeZoneId'],
    ['FSSAI expiry without number', { fssaiExpiresOn: '2027-01-01' }, 'body.fssaiNumber'],
  ])('%s → 400 on the field', async (_, extra, field) => {
    const res = await as(ADMIN_A, request(app).post(BASE)).send(cinema(extra));
    expect(res.status).toBe(400);
    expect(res.body.error.details.map((d) => d.path)).toContain(field);
  });

  test('D87: a city closed to new cinemas takes none, but its cinemas can still be edited', async () => {
    const c = await create();
    const city = db.__models.City.rows.find((r) => r.Id === c.cityId);
    city.AllowNewCinemaCreation = false;
    const res = await as(ADMIN_A, request(app).post(BASE)).send(cinema({ code: 'NEW', name: 'New' }));
    expect(res.body.error.details).toEqual([
      expect.objectContaining({ path: 'body.cityId', type: 'ref.closed' }),
    ]);
    const put = await as(ADMIN_A, request(app).put(`${BASE}/${c.id}`)).send({
      ...cinema({ name: 'Renamed' }),
      rowVersion: c.rowVersion,
    });
    expect(put.status).toBe(200);
  });

  test("GSTIN override: check digit, the cinema state's code and the company PAN", async () => {
    const wrongState = await as(ADMIN_A, request(app).post(BASE)).send(
      cinema({ gstinOverride: '29AAGCB7383J1Z4' }),
    );
    expect(wrongState.body.error.details[0]).toMatchObject({
      path: 'body.gstinOverride',
      type: 'gstin.state',
    });
    const checksum = await as(ADMIN_A, request(app).post(BASE)).send(
      cinema({ gstinOverride: '27AAPFU0939F1ZW' }),
    );
    expect(checksum.body.error.details[0].type).toBe('gstin.checksum');
    const pan = await as(ADMIN_A, request(app).post(BASE)).send(
      cinema({ companyId: 2, brandId: 2, gstinOverride: '27AAPFU0939F1ZV' }),
    );
    expect(pan.body.error.details[0].type).toBe('gstin.pan');
    expect((await create({ gstinOverride: '27aapfu0939f1zv' })).gstinOverride).toBe('27AAPFU0939F1ZV');
  });

  test('D144: a new GSTIN is an active one of the company in this state; a saved one stays valid', async () => {
    const save = (c, extra) =>
      as(ADMIN_A, request(app).put(`${BASE}/${c.id}`)).send({ ...cinema(extra), rowVersion: c.rowVersion });
    const c = await create({ gstinOverride: '27AAPFU0939F2ZU' });
    // switched off, of tenant B's company with the same PAN, and in nobody's list
    for (const gstinOverride of ['27AAPFU0939F3ZT', '27AAPFU0939F4ZS', '27AAPFU0939F5ZR']) {
      const res = await save(c, { gstinOverride });
      expect(res.status).toBe(400);
      expect(res.body.error.details).toEqual([
        expect.objectContaining({ path: 'body.gstinOverride', type: 'ref.invalid' }),
      ]);
    }
    // One that was typed before there was a list.
    db.__models.Cinema.rows.find((r) => r.Id === c.id).GstinOverride = '27AAPFU0939F5ZR';
    const kept = await save(c, { name: 'Renamed', gstinOverride: '27AAPFU0939F5ZR' });
    expect([kept.status, kept.body.gstinOverride]).toEqual([200, '27AAPFU0939F5ZR']);
    const main = await save(kept.body, { gstinOverride: null });
    expect([main.status, main.body.gstinOverride]).toEqual([200, null]);
  });

  test('duplicate code → 409 DUPLICATE on code; tenant B gets 404; box office (no Cinemas) 403', async () => {
    const c = await create();
    const dup = await as(ADMIN_A, request(app).post(BASE)).send(cinema({ name: 'Another' }));
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'code' } });
    expect((await as(ADMIN_B, request(app).get(`${BASE}/${c.id}`))).status).toBe(404);
    const put = await as(ADMIN_B, request(app).put(`${BASE}/${c.id}`)).send({
      ...cinema(),
      rowVersion: c.rowVersion,
    });
    expect(put.status).toBe(404);
    expect((await as(BOX_A, request(app).get(BASE))).status).toBe(403);
  });

  test('update keeps the business hours when omitted', async () => {
    const c = await create({ businessHoursId: 3 });
    const res = await as(ADMIN_A, request(app).put(`${BASE}/${c.id}`)).send({
      ...cinema({ name: 'Renamed' }),
      rowVersion: c.rowVersion,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'Renamed', businessHoursId: 3, businessDayStartHour: 3 });
  });

  test('R7: deactivate is refused while the cinema has an active screen (409 IN_USE)', async () => {
    const c = await create();
    db.__models.Screen.rows.push(seed({ Id: 900, TenantId: 10, CinemaId: c.id }));
    const res = await as(ADMIN_A, request(app).post(`${BASE}/${c.id}/deactivate`)).send({
      rowVersion: c.rowVersion,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: 'IN_USE', usedBy: 'screen' });
    db.__models.Screen.rows[0].IsActive = false;
    const ok = await as(ADMIN_A, request(app).post(`${BASE}/${c.id}/deactivate`)).send({
      rowVersion: c.rowVersion,
    });
    expect(ok.status).toBe(200);
  });

  test('a future show refuses deactivation and a new state, time zone or day start (D89, D111), nothing else', async () => {
    const c = await create();
    db.__models.TimeZone.rows.push(seed({ Id: 77, TimeZoneId: 77 }));
    db.__models.State.rows.push(seed({ Id: 77, StateId: 77 }));
    db.__models.City.rows.push(seed({ Id: 77, CityId: 77, StateId: 77 }));
    const show = {
      Id: 1,
      TenantId: 10,
      CinemaId: c.id,
      Status: 'CLOSED',
      EndsAtUtc: new Date(Date.now() + 6e4),
    };
    db.__models.Show.rows.push(show);
    const off = () =>
      as(ADMIN_A, request(app).post(`${BASE}/${c.id}/deactivate`)).send({ rowVersion: c.rowVersion });
    const put = (extra, rowVersion = c.rowVersion) =>
      as(ADMIN_A, request(app).put(`${BASE}/${c.id}`)).send({ ...cinema(), ...extra, rowVersion });
    for (const res of [await off(), await put({ timeZoneId: 77 }), await put({ stateId: 77, cityId: 77 })]) {
      expect(res.status).toBe(409);
      expect(res.body.error.details).toEqual({ reason: 'IN_USE', usedBy: 'show' });
    }
    const renamed = await put({ name: 'Renamed' });
    expect(renamed.status).toBe(200);
    // Over, or cancelled: free again.
    show.EndsAtUtc = new Date(Date.now() - 1);
    Object.assign(db.__models.Show.rows[0], { EndsAtUtc: show.EndsAtUtc });
    expect((await put({ timeZoneId: 77 }, renamed.body.rowVersion)).status).toBe(200);
  });
});

describe('cinema scope (UserCinema)', () => {
  test('a restricted user with no cinemas sees nothing; out-of-scope get/update/deactivate → 404', async () => {
    const c = await create();
    const list = await as(MGR_A, request(app).get(BASE));
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(0);
    expect((await as(MGR_A, request(app).get(`${BASE}/${c.id}`))).status).toBe(404);
    const put = await as(MGR_A, request(app).put(`${BASE}/${c.id}`)).send({
      ...cinema(),
      rowVersion: c.rowVersion,
    });
    expect(put.status).toBe(404);
    const off = await as(MGR_A, request(app).post(`${BASE}/${c.id}/deactivate`)).send({
      rowVersion: c.rowVersion,
    });
    expect(off.status).toBe(404);
    expect((await as(MGR_A, request(app).get(`${BASE}/${c.id}/operating-hours`))).status).toBe(404);
  });

  test('a restricted user sees and edits only assigned cinemas; cannot create', async () => {
    const mine = await create();
    const other = await create({ code: 'PUN01', name: 'Uttam Pune' });
    await withPrincipal(MGR_A, { cinemaIds: [mine.id] }, async () => {
      const list = await as(MGR_A, request(app).get(BASE));
      expect(list.body.items.map((i) => i.id)).toEqual([mine.id]);
      expect((await as(MGR_A, request(app).get(`${BASE}/${other.id}`))).status).toBe(404);
      const put = await as(MGR_A, request(app).put(`${BASE}/${mine.id}`)).send({
        ...cinema({ name: 'Mine' }),
        rowVersion: mine.rowVersion,
      });
      expect(put.status).toBe(200);
      const post = await as(MGR_A, request(app).post(BASE)).send(cinema({ code: 'NEW', name: 'New' }));
      expect(post.status).toBe(403);
    });
  });

  test.each([
    ['companyId', { companyId: 2, brandId: 2 }],
    ['gstinOverride', { gstinOverride: '27AAPFU0939F1ZV' }],
    ['stateId', { stateId: 2, cityId: 2 }],
    ['timeZoneId', { timeZoneId: 2 }],
    ['businessHoursId', { businessHoursId: 3 }],
  ])(
    'F10: a restricted user cannot change %s of their own cinema; a tenant-wide user can',
    async (field, change) => {
      db.__models.TimeZone.rows.push(seed({ Id: 2, IanaName: 'Asia/Dubai' }));
      const mine = await create();
      await withPrincipal(MGR_A, { cinemaIds: [mine.id] }, async () => {
        const put = await as(MGR_A, request(app).put(`${BASE}/${mine.id}`)).send({
          ...cinema(change),
          rowVersion: mine.rowVersion,
        });
        expect(put.status).toBe(403);
        expect(put.body.error.message).toContain(field);
      });
      const ok = await as(ADMIN_A, request(app).put(`${BASE}/${mine.id}`)).send({
        ...cinema(change),
        rowVersion: mine.rowVersion,
      });
      expect(ok.status).toBe(200);
    },
  );

  test('F10: a restricted user may resend the same values (and leave the day start out)', async () => {
    const mine = await create({ gstinOverride: '27AAPFU0939F1ZV', businessHoursId: 3 });
    await withPrincipal(MGR_A, { cinemaIds: [mine.id] }, async () => {
      const put = await as(MGR_A, request(app).put(`${BASE}/${mine.id}`)).send({
        ...cinema({ name: 'Renamed', gstinOverride: '27AAPFU0939F1ZV' }),
        rowVersion: mine.rowVersion,
      });
      expect([put.status, put.body.businessDayStartHour]).toEqual([200, 3]);
      // Leaving the GSTIN override out clears it (PUT replaces): that is a change too.
      const cleared = await as(MGR_A, request(app).put(`${BASE}/${mine.id}`)).send({
        ...cinema({ name: 'Renamed' }),
        rowVersion: put.body.rowVersion,
      });
      expect(cleared.status).toBe(403);
    });
  });

  test('tenant-wide users (cinemaIds null) see every cinema', async () => {
    await create();
    await create({ code: 'PUN01', name: 'Uttam Pune' });
    expect((await as(ADMIN_A, request(app).get(BASE))).body.total).toBe(2);
  });
});

describe('operating hours', () => {
  const week = [
    { dayOfWeek: 1, opensAt: '09:00', closesAt: '23:30' },
    { dayOfWeek: 5, opensAt: '09:00', closesAt: '02:00' }, // closes after midnight
    { dayOfWeek: 7, isClosed: true },
  ];

  test('replace the week in one go; stale rowVersion → 409; tenant B → 404', async () => {
    const c = await create();
    const res = await as(ADMIN_A, request(app).put(`${BASE}/${c.id}/operating-hours`)).send({
      rowVersion: c.rowVersion,
      items: week,
    });
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      { dayOfWeek: 1, isClosed: false, opensAt: '09:00', closesAt: '23:30' },
      { dayOfWeek: 5, isClosed: false, opensAt: '09:00', closesAt: '02:00' },
      { dayOfWeek: 7, isClosed: true, opensAt: null, closesAt: null },
    ]);
    const got = await as(ADMIN_A, request(app).get(`${BASE}/${c.id}/operating-hours`));
    expect(got.body.rowVersion).toBe(res.body.rowVersion);
    // R25: what GET returns can be PUT back unchanged (closed day with null times).
    const back = await as(ADMIN_A, request(app).put(`${BASE}/${c.id}/operating-hours`)).send({
      rowVersion: got.body.rowVersion,
      items: got.body.items,
    });
    expect(back.status).toBe(200);
    expect(back.body.items).toEqual(res.body.items);
    const stale = await as(ADMIN_A, request(app).put(`${BASE}/${c.id}/operating-hours`)).send({
      rowVersion: c.rowVersion,
      items: [],
    });
    expect(stale.body.error.code).toBe('STALE_WRITE');
    expect((await as(ADMIN_B, request(app).get(`${BASE}/${c.id}/operating-hours`))).status).toBe(404);
  });

  test.each([
    ['missing opensAt', [{ dayOfWeek: 1, closesAt: '10:00' }], 'body.items.0.opensAt'],
    ['same open and close', [{ dayOfWeek: 1, opensAt: '10:00', closesAt: '10:00' }], 'body.items.0.closesAt'],
    ['times on a closed day', [{ dayOfWeek: 1, isClosed: true, opensAt: '10:00' }], 'body.items.0.opensAt'],
    ['day 8', [{ dayOfWeek: 8, opensAt: '10:00', closesAt: '11:00' }], 'body.items.0.dayOfWeek'],
    ['25:00', [{ dayOfWeek: 1, opensAt: '25:00', closesAt: '11:00' }], 'body.items.0.opensAt'],
    [
      'a day twice',
      [
        { dayOfWeek: 1, opensAt: '10:00', closesAt: '11:00' },
        { dayOfWeek: 1, opensAt: '12:00', closesAt: '13:00' },
      ],
      'body.items.1',
    ],
  ])('%s → 400', async (_, items, field) => {
    const c = await create();
    const res = await as(ADMIN_A, request(app).put(`${BASE}/${c.id}/operating-hours`)).send({
      rowVersion: c.rowVersion,
      items,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toBe(field);
  });
});

describe('review fixes', () => {
  test('coordinates come in pairs; ERP code must be ASCII', async () => {
    const lat = await as(ADMIN_A, request(app).post(BASE)).send(cinema({ longitude: undefined }));
    expect(lat.body.error.details[0].path).toBe('body.longitude');
    const erp = await as(ADMIN_A, request(app).post(BASE)).send(cinema({ erpCode: 'ABC€' }));
    expect(erp.body.error.details[0].path).toBe('body.erpCode');
  });

  test("another tenant's area → 400 on the field", async () => {
    db.__models.Area.rows.push(seed({ Id: 1, TenantId: 20, Name: 'B area', Code: 'BA' }));
    const res = await as(ADMIN_A, request(app).post(BASE)).send(cinema({ areaId: 1 }));
    expect(res.body.error.details[0].path).toBe('body.areaId');
  });

  test('tenant B and out-of-scope users get 404 on hours PUT and activate', async () => {
    const c = await create();
    const body = { rowVersion: c.rowVersion, items: [] };
    expect((await as(ADMIN_B, request(app).put(`${BASE}/${c.id}/operating-hours`)).send(body)).status).toBe(
      404,
    );
    expect((await as(MGR_A, request(app).put(`${BASE}/${c.id}/operating-hours`)).send(body)).status).toBe(
      404,
    );
    expect(
      (await as(ADMIN_B, request(app).post(`${BASE}/${c.id}/activate`)).send({ rowVersion: c.rowVersion }))
        .status,
    ).toBe(404);
  });
});

describe('seat rules (D83)', () => {
  function seedScreens(cinemaId) {
    const M = db.__models;
    M.Screen.rows.push(
      seed({ Id: 51, TenantId: 10, CinemaId: cinemaId, Code: 'S1', Name: 'Audi 1' }),
      seed({ Id: 52, TenantId: 10, CinemaId: 999, Code: 'S2', Name: 'Elsewhere' }),
      seed({ Id: 53, TenantId: 10, CinemaId: cinemaId, Code: 'S3', Name: 'Closed', IsActive: false }),
    );
    M.SeatCategory.rows.push(
      seed({ Id: 61, TenantId: 10, Code: 'GOLD', Name: 'Gold' }),
      seed({ Id: 62, TenantId: 10, Code: 'OLD', Name: 'Old', IsActive: false }),
    );
    const { CINEMA_CLOCK_SQL } = require('../src/services/cinemaClock');
    db.__setSql((sql) => {
      if (sql !== CINEMA_CLOCK_SQL) throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
      return [{ IanaName: 'Asia/Kolkata', BusinessDayStartHour: 6 }];
    });
    const replaced = { TenantId: 10, ScreenId: 51, Status: 'PUBLISHED', EffectiveFromDate: '2099-01-01' };
    M.ScreenLayout.rows.push(
      seed({ ...replaced, Id: 4, Version: 4, EffectiveToDate: '2099-01-01' }),
      seed({ ...replaced, Id: 5, Version: 5, EffectiveToDate: null }),
      seed({
        Id: 1,
        TenantId: 10,
        ScreenId: 51,
        Status: 'PUBLISHED',
        IsCurrent: true,
        EffectiveToDate: null,
      }),
      seed({ Id: 2, TenantId: 10, ScreenId: 51, Status: 'PUBLISHED', EffectiveToDate: '2020-01-01' }),
      seed({ Id: 3, TenantId: 10, ScreenId: 51, Status: 'DRAFT', EffectiveToDate: null }),
    );
    M.Seat.rows.push(
      { Id: 71, TenantId: 10, ScreenId: 51, ScreenLayoutId: 1, Label: 'A1' },
      { Id: 72, TenantId: 10, ScreenId: 51, ScreenLayoutId: 2, Label: 'B2' },
      { Id: 73, TenantId: 10, ScreenId: 51, ScreenLayoutId: 3, Label: 'C3' },
      { Id: 74, TenantId: 10, ScreenId: 51, ScreenLayoutId: 4, Label: 'D4' },
    );
  }

  test('channel rules: saved whole, sorted, labels upper-cased; GET round-trips; stale → 409; B → 404', async () => {
    const c = await create();
    seedScreens(c.id);
    const url = `${BASE}/${c.id}/seat-channel-rules`;
    const empty = await as(ADMIN_A, request(app).get(url));
    expect(empty.body).toEqual({ items: [], rowVersion: c.rowVersion });
    const res = await as(ADMIN_A, request(app).put(url)).send({
      rowVersion: c.rowVersion,
      items: [
        { screenId: 51, seatLabel: 'a1', blockFor: 'ONLINE' },
        { screenId: 51, seatCategoryId: 61, blockFor: 'POS', note: 'Gold at the counter only online' },
        { blockFor: 'POS' },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      { screenId: null, seatCategoryId: null, seatLabel: null, blockFor: 'POS', note: null },
      { screenId: 51, seatCategoryId: null, seatLabel: 'A1', blockFor: 'ONLINE', note: null },
      {
        screenId: 51,
        seatCategoryId: 61,
        seatLabel: null,
        blockFor: 'POS',
        note: 'Gold at the counter only online',
      },
    ]);
    const got = await as(ADMIN_A, request(app).get(url));
    expect(got.body).toEqual(res.body);
    const back = await as(ADMIN_A, request(app).put(url)).send(got.body);
    expect(back.status).toBe(200);
    const stale = await as(ADMIN_A, request(app).put(url)).send({ rowVersion: c.rowVersion, items: [] });
    expect(stale.body.error.code).toBe('STALE_WRITE');
    expect((await as(ADMIN_B, request(app).get(url))).status).toBe(404);
    expect((await as(MGR_A, request(app).get(url))).status).toBe(404);
  });

  test.each([
    ['screen of another cinema', [{ screenId: 52, blockFor: 'ONLINE' }], 'body.items.0.screenId'],
    ['inactive category', [{ seatCategoryId: 62, blockFor: 'ONLINE' }], 'body.items.0.seatCategoryId'],
    ['unknown seat', [{ screenId: 51, seatLabel: 'Z9', blockFor: 'ONLINE' }], 'body.items.0.seatLabel'],
    [
      'seat of a layout no longer used',
      [{ screenId: 51, seatLabel: 'B2', blockFor: 'ONLINE' }],
      'body.items.0.seatLabel',
    ],
    [
      'seat only in a draft',
      [{ screenId: 51, seatLabel: 'C3', blockFor: 'ONLINE' }],
      'body.items.0.seatLabel',
    ],
    [
      'seat of a version replaced from its own first day',
      [{ screenId: 51, seatLabel: 'D4', blockFor: 'ONLINE' }],
      'body.items.0.seatLabel',
    ],
    ['seat without screen', [{ seatLabel: 'A1', blockFor: 'ONLINE' }], 'body.items.0.seatLabel'],
    [
      'seat and category',
      [{ screenId: 51, seatLabel: 'A1', seatCategoryId: 61, blockFor: 'ONLINE' }],
      'body.items.0.seatLabel',
    ],
    ['bad side', [{ blockFor: 'KIOSK' }], 'body.items.0.blockFor'],
    ['inactive screen not on the list yet', [{ screenId: 53, blockFor: 'ONLINE' }], 'body.items.0.screenId'],
    [
      'seat on a screen of another cinema: only the screen error',
      [{ screenId: 52, seatLabel: 'Z9', blockFor: 'ONLINE' }],
      'body.items.0.screenId',
    ],
    ['same scope twice', [{ blockFor: 'POS' }, { blockFor: 'POS' }], 'body.items.1'],
  ])('channel rules: %s → 400', async (_, items, path) => {
    const c = await create();
    seedScreens(c.id);
    const res = await as(ADMIN_A, request(app).put(`${BASE}/${c.id}/seat-channel-rules`)).send({
      rowVersion: c.rowVersion,
      items,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details.map((d) => d.path)).toContain(path);
  });

  test('release rules: weekdays stored as a mask and read back as ISO days; dates and screen checked', async () => {
    const c = await create();
    seedScreens(c.id);
    const url = `${BASE}/${c.id}/house-release-rules`;
    const res = await as(ADMIN_A, request(app).put(url)).send({
      rowVersion: c.rowVersion,
      items: [
        {
          screenId: 51,
          releaseMinutesBeforeShow: 30,
          daysOfWeek: [5, 1],
          fromDate: '2027-01-01',
          toDate: '2027-01-31',
        },
        { releaseMinutesBeforeShow: 90, daysOfWeek: [7, 6] },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      {
        screenId: null,
        releaseMinutesBeforeShow: 90,
        daysOfWeek: [6, 7],
        fromDate: null,
        toDate: null,
        note: null,
      },
      {
        screenId: 51,
        releaseMinutesBeforeShow: 30,
        daysOfWeek: [1, 5],
        fromDate: '2027-01-01',
        toDate: '2027-01-31',
        note: null,
      },
    ]);
    expect(db.__models.HouseSeatReleaseRule.rows.map((r) => r.DaysOfWeek).sort()).toEqual([17, 96]);
    expect((await as(ADMIN_A, request(app).get(url))).body).toEqual(res.body);
    const bad = await as(ADMIN_A, request(app).put(url)).send({
      rowVersion: res.body.rowVersion,
      items: [
        { releaseMinutesBeforeShow: 30, daysOfWeek: [1], fromDate: '2027-02-01', toDate: '2027-01-01' },
        { screenId: 52, releaseMinutesBeforeShow: 30, daysOfWeek: [1] },
      ],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.map((d) => d.path)).toEqual([
      'body.items.0.toDate',
      'body.items.1.screenId',
    ]);
    const twice = await as(ADMIN_A, request(app).put(url)).send({
      rowVersion: res.body.rowVersion,
      items: [
        { releaseMinutesBeforeShow: 30, daysOfWeek: [1, 2], note: '' },
        { releaseMinutesBeforeShow: 30, daysOfWeek: [2, 1] },
      ],
    });
    expect(twice.body.error.details.map((d) => d.path)).toEqual(['body.items.1']);
    const none = await as(ADMIN_A, request(app).put(url)).send({
      rowVersion: res.body.rowVersion,
      items: [{ releaseMinutesBeforeShow: 30, daysOfWeek: [] }],
    });
    expect(none.status).toBe(400);
    expect(
      (await as(ADMIN_B, request(app).put(url)).send({ rowVersion: res.body.rowVersion, items: [] })).status,
    ).toBe(404);
  });

  test('a manager of another cinema gets 404 on every seat-rule route (A61)', async () => {
    const c = await create();
    const restore = overridePrincipal(MGR_A, { cinemaIds: [c.id + 1] });
    try {
      for (const tab of ['seat-channel-rules', 'house-release-rules']) {
        expect((await as(MGR_A, request(app).get(`${BASE}/${c.id}/${tab}`))).status).toBe(404);
        const put = await as(MGR_A, request(app).put(`${BASE}/${c.id}/${tab}`)).send({
          rowVersion: c.rowVersion,
          items: [],
        });
        expect(put.status).toBe(404);
      }
    } finally {
      restore();
    }
  });

  test('a seat label on a rejected screen is not looked up', async () => {
    const c = await create();
    seedScreens(c.id);
    const res = await as(ADMIN_A, request(app).put(`${BASE}/${c.id}/seat-channel-rules`)).send({
      rowVersion: c.rowVersion,
      items: [{ screenId: 52, seatLabel: 'Z9', blockFor: 'ONLINE' }],
    });
    expect(res.body.error.details.map((d) => d.path)).toEqual(['body.items.0.screenId']);
  });

  test('broken-seat setting defaults off and saves on the cinema', async () => {
    const c = await create();
    expect(c.showBrokenSeatsOnline).toBe(false);
    const on = await create({ code: 'MUM02', name: 'Second', showBrokenSeatsOnline: true });
    expect(on.showBrokenSeatsOnline).toBe(true);
  });
});
