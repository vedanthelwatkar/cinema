'use strict';
// Global masters: any signed-in staff user reads them; only platform admins write them, under
// withSystemContext, audited with no tenant. (No tenant-B case: these rows belong to no tenant.)
jest.mock('@cbp/db', () => {
  const { GLOBAL_MASTERS } = require('../src/masters/globalMasters');
  const uniqueCols = {
    UQ_Currency_Code: ['Code'],
    UQ_Currency_Name: ['Name'],
    UQ_TimeZone_IanaName: ['IanaName'],
    UQ_TimeZone_Name: ['DisplayName'],
    UQ_Language_Code: ['Code'],
    UQ_Country_Iso2: ['Iso2'],
    UQ_Country_Iso3: ['Iso3'],
    UQ_Country_Name: ['Name'],
    UQ_State_CountryId_Code: ['CountryId', 'Code'],
    UQ_State_CountryId_Name: ['CountryId', 'Name'],
    UQ_State_CountryId_GSTStateCode: ['CountryId', 'GstStateCode'],
    UQ_State_CountryId_LGDStateCode: ['CountryId', 'LgdStateCode'],
    UQ_City_StateId_CityCode: ['StateId', 'Code'],
    UQ_City_LGDLocalBodyCode: ['LgdLocalBodyCode'],
    UQ_Genre_Name: ['Name'],
    ...Object.fromEntries(
      [
        'CinemaTier',
        'CinemaGrade',
        'CinemaTerritory',
        'FilmTerritory',
        'PaymentMode',
        'CinemaBusinessHours',
        'Module',
      ].flatMap((t) => [
        [`UQ_${t}_Code`, ['Code']],
        [`UQ_${t}_Name`, ['Name']],
      ]),
    ),
    UQ_CinemaGrade_DisplayOrder: ['DisplayOrder'],
    UQ_Module_DisplayOrder: ['DisplayOrder'],
    UQ_CensorRating_CountryId_Code: ['CountryId', 'Code'],
    UQ_MovieFormat_Code: ['Code'],
    UQ_SoundFormat_Code: ['Code'],
    UQ_UnitOfMeasure_Code: ['Code'],
  };
  const specs = Object.fromEntries(
    GLOBAL_MASTERS.map((c) => [
      c.model,
      Object.fromEntries(Object.keys(c.unique).map((name) => [name, uniqueCols[name]])),
    ]),
  );
  return require('./fakeDb').createFakeDb({
    ...specs,
    Cinema: {},
    Show: {},
    MovieLanguage: {},
    CompanyGst: {},
    Distributor: {},
  });
});
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { GLOBAL_MASTERS } = require('../src/masters/globalMasters');
const { makeApp, bearer, ADMIN_A, BOX_A, PLATFORM } = require('./helpers');

const now = new Date();
const row = (extra) => ({
  IsActive: true,
  RowVersion: Buffer.alloc(8, 1),
  CreatedAtUtc: now,
  UpdatedAtUtc: now,
  ...extra,
});

let app;
beforeEach(() => {
  for (const m of Object.values(db.__models)) m.rows.length = 0;
  db.__models.Currency.rows.push(
    row({ Id: 1, Code: 'INR', Name: 'Indian Rupee', Symbol: '₹', MinorUnits: 2 }),
  );
  db.__models.Country.rows.push(row({ Id: 1, Name: 'India', Iso2: 'IN', Iso3: 'IND', PhoneCode: '+91' }));
  db.__models.State.rows.push(
    row({ Id: 1, CountryId: 1, Name: 'Maharashtra', Code: 'MH', GstStateCode: '27' }),
    row({ Id: 2, CountryId: 1, Name: 'Kerala', Code: 'KL', GstStateCode: '32' }),
    row({ Id: 3, CountryId: 1, Name: 'Closed', Code: 'CL', AllowNewCityCreation: false }),
  );
  db.__models.City.rows.push(
    row({ Id: 1, StateId: 1, Name: 'Mumbai', Code: 'MUM' }),
    row({ Id: 2, StateId: 1, Name: 'Pune', Code: 'PUN' }),
    row({ Id: 3, StateId: 2, Name: 'Kochi', Code: 'COK' }),
  );
  db.__models.TimeZone.rows.push(
    row({ Id: 1, IanaName: 'Asia/Kolkata', DisplayName: 'India Standard Time', UtcOffsetMinutes: 330 }),
  );
  audit.mockClear();
  app = makeApp();
});

const as = (p, req) => req.set('Authorization', bearer(p));

test('a field with a default that is not a guess: null is a 400, leaving it out gives the default', () => {
  const Joi = require('joi');
  const strict = {
    currencies: ['minorUnits'],
    countries: ['dateFormat', 'timeFormat'],
    states: ['stateType'],
    'film-territories': ['territoryType'],
    'business-hours': ['defaultIntervalMinutes'],
    'units-of-measure': ['toBaseFactor'],
  };
  for (const [key, names] of Object.entries(strict)) {
    const config = GLOBAL_MASTERS.find((c) => c.key === key);
    for (const op of ['create', 'update'])
      for (const name of names) {
        const field = Joi.object({ [name]: config.schemas[op].body[name] });
        expect(field.validate({ [name]: null }).error?.details[0].path).toEqual([name]);
        expect(field.validate({}).value[name]).toBe(config.fields[name].default);
      }
  }
});

describe('tenant reads (/api/admin/global-masters)', () => {
  test.each(GLOBAL_MASTERS.map((c) => [c.key]))(
    '%s: any signed-in staff user may list; 401 without a token',
    async (key) => {
      expect((await request(app).get(`/api/admin/global-masters/${key}`)).status).toBe(401);
      const res = await as(BOX_A, request(app).get(`/api/admin/global-masters/${key}`));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ page: 1, pageSize: 25 });
    },
  );

  test('cities by ids: names for the rows of another list (D103)', async () => {
    const list = (q) => as(ADMIN_A, request(app).get(`/api/admin/global-masters/cities?${q}`));
    const res = await list('ids=3,1,3,99&pageSize=100');
    expect(res.status).toBe(200);
    expect(res.body.items.map((c) => c.id).sort()).toEqual([1, 3]);
    const tooMany = Array.from({ length: 101 }, (_, i) => i + 1).join(',');
    for (const bad of ['', '0', '1,', 'x', '1;2', '3000000000', tooMany])
      expect((await list(`ids=${bad}`)).status).toBe(400);
  });

  test('cities filter by stateId; paginated; get by id; unknown id → 404', async () => {
    const res = await as(ADMIN_A, request(app).get('/api/admin/global-masters/cities?stateId=1&pageSize=1'));
    expect(res.body).toMatchObject({ total: 2, pageSize: 1 });
    expect(res.body.items[0]).toMatchObject({ name: 'Mumbai', stateId: 1 });
    expect((await as(ADMIN_A, request(app).get('/api/admin/global-masters/cities/3'))).body.name).toBe(
      'Kochi',
    );
    expect((await as(ADMIN_A, request(app).get('/api/admin/global-masters/cities/99'))).status).toBe(404);
    expect((await as(ADMIN_A, request(app).get('/api/admin/global-masters/cities?stateId=x'))).status).toBe(
      400,
    );
  });

  test('tenant users cannot write: no write routes there; platform routes → 403', async () => {
    const write = await as(ADMIN_A, request(app).post('/api/admin/global-masters/countries')).send({});
    expect(write.status).toBe(404);
    const platform = await as(ADMIN_A, request(app).post('/api/admin/platform/masters/countries')).send({
      name: 'Nepal',
      iso2: 'NP',
      iso3: 'NPL',
      phoneCode: '+977',
    });
    expect(platform.status).toBe(403);
    expect((await as(ADMIN_A, request(app).get('/api/admin/platform/masters/countries'))).status).toBe(403);
    expect(db.__models.Country.rows).toHaveLength(1);
  });
});

describe('platform edits (/api/admin/platform/masters)', () => {
  const P = '/api/admin/platform/masters';

  test.each(GLOBAL_MASTERS.map((c) => [c.key]))('%s: 400 on an empty body', async (key) => {
    const res = await as(PLATFORM, request(app).post(`${P}/${key}`)).send({});
    expect(res.status).toBe(400);
  });

  test('create a country (normalised), audited with no tenant; duplicate iso2 → 409', async () => {
    const res = await as(PLATFORM, request(app).post(`${P}/countries`)).send({
      name: 'Nepal',
      iso2: 'np',
      iso3: 'npl',
      phoneCode: '+977',
      currencyId: 1,
      timeZoneId: 1,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ iso2: 'NP', iso3: 'NPL', dateFormat: 'DD-MM-YYYY', timeFormat: '24H' });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: null, isPlatformAdmin: true }),
      expect.objectContaining({ action: 'MASTER_CREATED', entity: 'Country' }),
    );
    const dup = await as(PLATFORM, request(app).post(`${P}/countries`)).send({
      name: 'Other',
      iso2: 'NP',
      iso3: 'NPX',
      phoneCode: '+977',
      currencyId: 1,
      timeZoneId: 1,
    });
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'iso2' } });
  });

  test('D100: a country needs a currency and a time zone, and a phone code the client accepts', async () => {
    const res = await as(PLATFORM, request(app).post(`${P}/countries`)).send({
      name: 'Nepal',
      iso2: 'NP',
      iso3: 'NPL',
      phoneCode: '+9771',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details.map((d) => d.path).sort()).toEqual([
      'body.currencyId',
      'body.phoneCode',
      'body.timeZoneId',
    ]);
  });

  test('D100: the same city twice in a state → 409; a repeated name already there can be edited', async () => {
    const dup = await as(PLATFORM, request(app).post(`${P}/cities`)).send({ stateId: 1, name: 'Pune' });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'name' } });
    // As in the client's list: two local bodies with one name.
    db.__models.City.rows.push(row({ Id: 4, StateId: 1, Name: 'Pune' }));
    const city = (await as(PLATFORM, request(app).get(`${P}/cities/4`))).body;
    const put = await as(PLATFORM, request(app).put(`${P}/cities/4`)).send({
      stateId: 1,
      name: 'Pune',
      pincode: '411001',
      rowVersion: city.rowVersion,
    });
    expect(put.status).toBe(200);
  });

  test('D100: a repeated name can have its capitals corrected; an inactive twin says so', async () => {
    db.__models.City.rows.push(
      row({ Id: 6, StateId: 2, Name: 'KOLLAM' }),
      row({ Id: 7, StateId: 2, Name: 'KOLLAM' }),
      row({ Id: 8, StateId: 2, Name: 'Alappuzha', IsActive: false }),
    );
    const city = (await as(PLATFORM, request(app).get(`${P}/cities/7`))).body;
    const put = await as(PLATFORM, request(app).put(`${P}/cities/7`)).send({
      stateId: 2,
      name: 'Kollam',
      rowVersion: city.rowVersion,
    });
    expect(put.status).toBe(200);
    const twin = await as(PLATFORM, request(app).post(`${P}/cities`)).send({ stateId: 2, name: 'Alappuzha' });
    expect(twin.body.error).toMatchObject({ code: 'DUPLICATE', message: expect.stringMatching(/inactive/) });
  });

  test('D100: invisible currency symbols and GST codes no GSTIN can have are refused', async () => {
    const symbol = await as(PLATFORM, request(app).post(`${P}/currencies`)).send({
      code: 'XYZ',
      name: 'Test',
      symbol: '\u200B',
    });
    expect(symbol.body.error.details[0].path).toBe('body.symbol');
    const gst = await as(PLATFORM, request(app).post(`${P}/states`)).send({
      countryId: 1,
      name: 'Nowhere',
      code: 'NW',
      gstStateCode: '45',
    });
    expect(gst.body.error.details[0].path).toBe('body.gstStateCode');
  });

  test('D100: a row nobody has changed yet answers its creation time as updatedAtUtc', async () => {
    db.__models.City.rows.push(row({ Id: 5, StateId: 2, Name: 'Fresh', UpdatedAtUtc: null }));
    const { body } = await as(PLATFORM, request(app).get(`${P}/cities/5`));
    expect(body.updatedAtUtc).toBe(body.createdAtUtc);
  });

  test('refs must exist and be active; effectiveTo before effectiveFrom → 400', async () => {
    const bad = await as(PLATFORM, request(app).post(`${P}/states`)).send({
      countryId: 9,
      name: 'X',
      code: 'X',
    });
    expect(bad.body.error.details).toEqual([expect.objectContaining({ path: 'body.countryId' })]);
    const range = await as(PLATFORM, request(app).post(`${P}/cities`)).send({
      stateId: 1,
      name: 'Thane',
      effectiveFrom: '2026-01-02',
      effectiveTo: '2026-01-01',
    });
    expect(range.body.error.details[0].path).toBe('body.effectiveTo');
    const date = await as(PLATFORM, request(app).post(`${P}/cities`)).send({
      stateId: 1,
      name: 'Thane',
      effectiveFrom: '2026-02-30',
    });
    expect(date.body.error.details[0].path).toBe('body.effectiveFrom');
  });

  test('D87: a state closed to new cities takes none, but a city already in it can be edited', async () => {
    const post = (stateId) =>
      as(PLATFORM, request(app).post(`${P}/cities`)).send({ stateId, name: `City ${stateId}` });
    const closed = await post(3);
    expect(closed.body.error.details).toEqual([
      expect.objectContaining({ path: 'body.stateId', type: 'ref.closed' }),
    ]);
    const city = (await post(2)).body;
    db.__models.State.rows.find((s) => s.Id === 2).AllowNewCityCreation = false;
    const put = (stateId, rowVersion) =>
      as(PLATFORM, request(app).put(`${P}/cities/${city.id}`)).send({ stateId, name: 'Renamed', rowVersion });
    const kept = await put(2, city.rowVersion);
    expect(kept.status).toBe(200);
    expect((await put(3, kept.body.rowVersion)).body.error.details[0].type).toBe('ref.closed');
  });

  test('a time zone’s IANA name never changes; stale rowVersion → 409', async () => {
    const tz = (await as(PLATFORM, request(app).get(`${P}/time-zones/1`))).body;
    const rename = await as(PLATFORM, request(app).put(`${P}/time-zones/1`)).send({
      ianaName: 'Asia/Calcutta',
      displayName: 'IST',
      abbreviation: 'IST',
      windowsZoneId: 'India Standard Time',
      utcOffsetMinutes: 330,
      rowVersion: tz.rowVersion,
    });
    expect(rename.body.error.details[0].type).toBe('any.immutable');
    const ok = await as(PLATFORM, request(app).put(`${P}/time-zones/1`)).send({
      ianaName: 'Asia/Kolkata',
      displayName: 'IST',
      abbreviation: 'IST',
      windowsZoneId: 'India Standard Time',
      utcOffsetMinutes: 330,
      rowVersion: tz.rowVersion,
    });
    expect(ok.status).toBe(200);
    const stale = await as(PLATFORM, request(app).post(`${P}/time-zones/1/deactivate`)).send({
      rowVersion: tz.rowVersion,
    });
    expect(stale.body.error.code).toBe('STALE_WRITE');
  });
});

describe('D101: the lists that used to belong to each company', () => {
  const BASE = '/api/admin/platform/masters';
  const add = (key, body, p = PLATFORM) =>
    request(app).post(`${BASE}/${key}`).set('Authorization', bearer(p)).send(body);

  test.each([
    ['cinema-tiers', {}],
    ['cinema-grades', { displayOrder: 9 }],
    ['cinema-territories', {}],
    ['film-territories', {}],
    ['payment-modes', { allowOnline: true }],
    ['business-hours', { startTime: '04:00' }],
    ['modules', { displayOrder: 9 }],
  ])('%s: a platform admin adds, a company only reads; code and name are unique', async (key, extra) => {
    const made = await add(key, { code: 'new_1', name: 'New', ...extra });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ code: 'NEW_1', name: 'New', isActive: true });
    const read = await request(app)
      .get(`/api/admin/global-masters/${key}`)
      .set('Authorization', bearer(ADMIN_A));
    expect(read.body.items.map((r) => r.code)).toEqual(['NEW_1']);
    expect((await add(key, { code: 'X', name: 'X', ...extra }, ADMIN_A)).status).toBe(403);
    // The company's own copy of the list is gone.
    const old = await request(app).get(`/api/admin/masters/${key}`).set('Authorization', bearer(ADMIN_A));
    expect(old.status).toBe(404);
    const twin = await add(key, { code: 'NEW_1', name: 'Other', ...extra });
    expect(twin.body.error).toMatchObject({ code: 'DUPLICATE', details: { field: 'code' } });
    expect((await add(key, { code: 'A-B', name: 'Dash', ...extra })).status).toBe(400);
  });

  test('grades need a place in the order, each its own', async () => {
    expect((await add('cinema-grades', { code: 'A', name: 'A' })).status).toBe(400);
    expect((await add('cinema-grades', { code: 'A', name: 'A', displayOrder: 0 })).status).toBe(400);
    expect((await add('cinema-grades', { code: 'A', name: 'A', displayOrder: 1 })).status).toBe(201);
    const same = await add('cinema-grades', { code: 'B', name: 'B', displayOrder: 1 });
    expect(same.body.error.details).toEqual({ field: 'displayOrder' });
  });

  test('film territories are circuits unless marked national', async () => {
    expect((await add('film-territories', { code: 'A', name: 'A' })).body.territoryType).toBe('CIRCUIT');
    const national = await add('film-territories', { code: 'B', name: 'B', territoryType: 'NATIONAL' });
    expect(national.body.territoryType).toBe('NATIONAL');
    expect((await add('film-territories', { code: 'C', name: 'C', territoryType: 'STATE' })).status).toBe(
      400,
    );
  });

  test('D102: business hours start on a whole hour, fixed while any cinema uses them', async () => {
    for (const startTime of ['04:30', '24:00', '4:00'])
      expect((await add('business-hours', { code: 'A', name: 'A', startTime })).status).toBe(400);
    const made = (await add('business-hours', { code: 'A', name: 'A', startTime: '04:00' })).body;
    expect(made).toMatchObject({ startTime: '04:00', defaultIntervalMinutes: 15 });
    const put = (body) =>
      as(PLATFORM, request(app).put(`${BASE}/business-hours/${made.id}`)).send({
        code: 'A',
        name: 'A',
        startTime: '04:00',
        rowVersion: made.rowVersion,
        ...body,
      });
    db.__models.Cinema.rows.push(row({ Id: 1, TenantId: 20, CinemaBusinessHoursId: made.id }));
    const moved = await put({ startTime: '05:00' });
    expect(moved.status).toBe(400);
    expect(moved.body.error.details[0]).toMatchObject({ path: 'body.startTime', type: 'any.locked' });
  });

  test('D102: business hours in use can be renamed; unused ones can start later', async () => {
    const hours = async (code) =>
      (await add('business-hours', { code, name: code, startTime: '04:00' })).body;
    const [used, free] = [await hours('A'), await hours('B')];
    db.__models.Cinema.rows.push(row({ Id: 1, TenantId: 20, CinemaBusinessHoursId: used.id }));
    const put = (h, body) =>
      as(PLATFORM, request(app).put(`${BASE}/business-hours/${h.id}`)).send({
        code: h.code,
        name: h.name,
        startTime: h.startTime,
        rowVersion: h.rowVersion,
        ...body,
      });
    expect((await put(used, { name: 'Renamed' })).status).toBe(200);
    expect((await put(free, { startTime: '05:00' })).body.startTime).toBe('05:00');
  });

  test('D111: a film format stays 2D or 3D once any show uses it; the rest can change', async () => {
    const made = (await add('movie-formats', { code: 'X3D', name: 'X', is3D: false })).body;
    let { rowVersion } = made;
    const put = async (body) => {
      const res = await as(PLATFORM, request(app).put(`${BASE}/movie-formats/${made.id}`)).send({
        code: 'X3D',
        name: 'X',
        is3D: false,
        rowVersion,
        ...body,
      });
      if (res.status === 200) ({ rowVersion } = res.body);
      return res;
    };
    expect((await put({ is3D: true })).body.is3D).toBe(true);
    db.__models.Show.rows.push(row({ Id: 1, TenantId: 20, MovieFormatId: made.id }));
    const refused = await put({ is3D: false });
    expect(refused.status).toBe(400);
    expect(refused.body.error.details[0]).toMatchObject({ path: 'body.is3D', type: 'any.locked' });
    expect((await put({ is3D: true, name: 'Renamed' })).body.name).toBe('Renamed');
  });

  test('D111: the codes the tax is found by stay once a film or a cinema uses them', async () => {
    const lang = (await add('languages', { code: 'xx', name: 'Test' })).body;
    const putLang = (body) =>
      as(PLATFORM, request(app).put(`${BASE}/languages/${lang.id}`)).send({
        code: 'xx',
        name: 'Test',
        rowVersion: lang.rowVersion,
        ...body,
      });
    db.__models.MovieLanguage.rows.push(row({ Id: 1, TenantId: 20, MovieId: 1, LanguageId: lang.id }));
    const refused = await putLang({ code: 'yy' });
    expect(refused.status).toBe(400);
    expect(refused.body.error.details[0]).toMatchObject({ path: 'body.code', type: 'any.locked' });
    expect((await putLang({ name: 'Renamed' })).body.name).toBe('Renamed');

    const putState = (body) =>
      as(PLATFORM, request(app).put(`${BASE}/states/2`)).send({
        countryId: 1,
        name: 'Kerala',
        code: 'KL',
        rowVersion: Buffer.alloc(8, 1).toString('base64'),
        ...body,
      });
    // no GSTIN of its own: being in the state is enough
    db.__models.Cinema.rows.push(row({ Id: 1, TenantId: 20, StateId: 2, GstinOverride: null }));
    const state = await putState({ gstStateCode: '33' });
    expect(state.status).toBe(400);
    expect(state.body.error.details[0]).toMatchObject({ path: 'body.gstStateCode', type: 'any.locked' });
    expect((await putState({ gstStateCode: '32', name: 'Keralam' })).body.name).toBe('Keralam');
  });

  test('D102: a module’s code is fixed, because sales channels list it', async () => {
    const made = (await add('modules', { code: 'PARKING', name: 'Parking', displayOrder: 3 })).body;
    expect(made.isSalesModule).toBe(false);
    const put = (body) =>
      as(PLATFORM, request(app).put(`${BASE}/modules/${made.id}`)).send({
        code: 'PARKING',
        name: 'Parking',
        displayOrder: 3,
        rowVersion: made.rowVersion,
        ...body,
      });
    const recoded = await put({ code: 'PARK' });
    expect(recoded.body.error.details[0]).toMatchObject({ path: 'body.code', type: 'any.immutable' });
    expect((await put({ isSalesModule: true })).body.isSalesModule).toBe(true);
  });

  test('a payment mode must be allowed online or offline', async () => {
    const none = await add('payment-modes', { code: 'A', name: 'A' });
    expect(none.status).toBe(400);
    expect(none.body.error.details[0].path).toBe('body.allowOnline');
    // Only a row loaded straight into the database can be retired with both off.
    db.__models.PaymentMode.rows.push(
      row({ Id: 50, Code: 'OLD', Name: 'Old', IsActive: false, AllowOnline: false, AllowOffline: false }),
    );
    const on = await request(app)
      .post(`${BASE}/payment-modes/50/activate`)
      .set('Authorization', bearer(PLATFORM))
      .send({ rowVersion: Buffer.alloc(8, 1).toString('base64') });
    expect(on.status).toBe(409);
    expect(on.body.error.message).toMatch(/online or offline first/);
  });
});

test('a time zone the runtime does not know is refused (typos cannot be fixed later)', async () => {
  const res = await as(PLATFORM, request(app).post('/api/admin/platform/masters/time-zones')).send({
    ianaName: 'Asia/Kolkatta',
    displayName: 'IST',
    abbreviation: 'IST',
    windowsZoneId: 'India Standard Time',
    utcOffsetMinutes: 330,
  });
  expect(res.body.error.details[0].path).toBe('body.ianaName');
});

test('aliases are refused with the canonical name; renamed current names are accepted (D32)', async () => {
  const post = (ianaName) =>
    as(PLATFORM, request(app).post('/api/admin/platform/masters/time-zones')).send({
      ianaName,
      displayName: ianaName,
      abbreviation: 'TST',
      windowsZoneId: ianaName,
      utcOffsetMinutes: 0,
    });
  const calcutta = await post('Asia/Calcutta');
  expect(calcutta.status).toBe(400);
  expect(calcutta.body.error.details[0]).toMatchObject({ path: 'body.ianaName', type: 'zone.alias' });
  expect(calcutta.body.error.details[0].message).toMatch('Asia/Kolkata');
  const eastern = await post('US/Eastern');
  expect(eastern.body.error.details[0]).toMatchObject({ type: 'zone.alias' });
  expect(eastern.body.error.details[0].message).toMatch('America/New_York');
  expect((await post('Asia/Kathmandu')).status).toBe(201);
  expect((await post('Europe/Kyiv')).status).toBe(201);
});

test('canonicalZone: every legacy entry is refused and its current name accepted by this runtime', () => {
  const { canonicalZone, ICU_LEGACY } = require('../src/masters/globalMasters');
  for (const [legacy, current] of Object.entries(ICU_LEGACY)) {
    expect(canonicalZone(legacy)).toEqual({ ok: false, use: current });
    expect(canonicalZone(current)).toEqual({ ok: true });
  }
  expect(canonicalZone('UTC')).toEqual({ ok: true });
  expect(canonicalZone('Asia/Kolkatta')).toEqual({ ok: false });
});
