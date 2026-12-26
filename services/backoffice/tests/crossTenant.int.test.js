'use strict';
// A62: tenant B gets 404 on every by-id route of tenant A's data, on real SQL Server with RLS on.
// The matrix comes from the OpenAPI spec: every tenant path with a path parameter, every method,
// with a body that passes validation (so the 404 comes from the tenant check, not a 400), and A's
// rows read back unchanged afterwards. A path missing from the matrix fails the last test unless
// SKIPPED names where it is covered. A61: a cinema-restricted manager gets 404 for a layout and a
// seat-block release on a screen outside their cinemas.
// G11: then A performs every write in the spec, and each must leave an AuditLog row carrying its
// request id. A new write route fails the last test until it is exercised here or listed in
// NOT_AUDITED with a reason.
const request = require('supertest');
const bcrypt = require('bcryptjs');
const sharp = require('sharp');
const { closeDb, withSystemContext } = require('@cbp/db');
const { setup, sql, showableFilm, NO_TAX } = require('./intSetup');
const { suffix } = require('../../../scripts/integration/fixtures');
const spec = require('../../../openapi/backoffice.json');

const API = '/api/admin';
let app;
let login;
let platform;
let geo;
let A;
let B;
const ids = {};
const VOUCHER = {
  name: 'Cross voucher',
  codeType: 'GENERATED',
  codeCount: 1,
  discountType: 'FLAT',
  valuePaise: 5000,
  validFromUtc: '2027-01-01T00:00:00Z',
  validToUtc: '2027-02-01T00:00:00Z',
};
const as = (auth, req) => req.set('Authorization', auth);

async function post(path, body, auth = A.auth) {
  const res = await as(auth, request(app).post(`${API}${path}`)).send(body);
  if (res.status !== 201 && res.status !== 200)
    throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}
const get = async (path, auth = A.auth) => as(auth, request(app).get(`${API}${path}`));

const MASTERS = {
  areas: (geo) => ({ code: 'AR1', name: 'Area', cityId: geo.CityId }),
  territories: (geo) => ({ code: 'TR1', name: 'Territory', stateId: geo.StateId }),
  'cinema-types': () => ({ code: 'CT1', name: 'Type' }),
  'seat-categories': () => ({ code: 'SC1', name: 'Gold', colorHex: '#FFAA00' }),
  'sales-channels': () => ({ code: 'KIOSK', name: 'Kiosk', channelType: 'OFFLINE', allowedModules: ['FNB'] }),
  distributors: () => ({ code: 'D1', name: 'Distributor' }),
  people: () => ({ code: 'P1', name: 'Person' }),
};

const seats = (categoryId) =>
  Array.from({ length: 4 }, (_, i) => ({
    row: 'A',
    number: i + 1,
    label: `A${i + 1}`,
    x: i,
    y: 0,
    seatCategoryId: categoryId,
    type: 'NORMAL',
    coupleGroup: null,
  }));

async function seedUser(t, email, roleName, cinemaIds = []) {
  let id;
  await withSystemContext('test:seed-cross-tenant-user', async () => {
    const [u] = await sql(
      `INSERT INTO dbo.[User] (TenantId, Email, PasswordHash, Name) OUTPUT INSERTED.Id AS id VALUES (:t, :e, :h, 'Seeded')`,
      { t: t.id, e: email, h: bcrypt.hashSync('seeded user passphrase', 4) },
    );
    id = u.id;
    await sql(
      `INSERT INTO dbo.UserRole (TenantId, UserId, RoleId)
       SELECT :t, :u, r.Id FROM dbo.Role r WHERE r.TenantId = :t AND r.Name = :role AND r.IsSystem = 1`,
      { t: t.id, u: id, role: roleName },
    );
    for (const c of cinemaIds)
      await sql('INSERT INTO dbo.UserCinema (TenantId, UserId, CinemaId) VALUES (:t, :u, :c)', {
        t: t.id,
        u: id,
        c,
      });
  });
  return id;
}

beforeAll(async () => {
  ({
    app,
    login,
    platform,
    tenants: [A, B],
  } = await setup(2, {}, { procedures: NO_TAX }));
  [geo] = await sql(
    `SELECT TOP 1 c.CityId, c.StateId, (SELECT TOP 1 CountryId FROM Master.State s WHERE s.StateId = c.StateId) AS CountryId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId,
            (SELECT TOP 1 Id FROM dbo.CensorRating WHERE IsActive = 1 ORDER BY Id) AS CensorRatingId
       FROM Master.City c WHERE c.IsActive = 1 ORDER BY c.CityId`,
  );
  for (const [key, body] of Object.entries(MASTERS))
    ids[`masters/${key}`] = (await post(`/masters/${key}`, body(geo))).id;
  [{ Id: ids['masters/film-territories'] }] = await sql(
    "SELECT FilmTerritoryId AS Id FROM Master.FilmTerritory WHERE FilmTerritoryCode = 'MUM'",
  );
  const company = await post('/masters/companies', {
    name: 'Cross Co',
    shortName: 'XC',
    companyType: 'PRIVATE_LIMITED',
    pan: 'CROSS0001X',
  });
  ids['masters/companies'] = company.id;
  ids['payment-accounts'] = (
    await post('/payment-accounts', { companyId: company.id, appId: 'APP', secretKey: 'cross-tenant' })
  ).id;
  ids.vouchers = (await post('/vouchers', VOUCHER)).id;
  ids['masters/brands'] = (
    await post('/masters/brands', { companyId: company.id, code: 'B1', name: 'Brand' })
  ).id;
  const cinema = (code) =>
    post('/cinemas', {
      companyId: company.id,
      code,
      name: `Cinema ${code}`,
      stateId: geo.StateId,
      cityId: geo.CityId,
      addressLine1: 'Main Road',
      timeZoneId: geo.TimeZoneId,
    });
  const [c1, c2] = [await cinema('XC1'), await cinema('XC2')];
  ids.cinemas = c1.id;
  const screen = await post('/screens', {
    cinemaId: c1.id,
    code: 'S1',
    name: 'Screen',
    screenType: 'STANDARD',
  });
  ids.screens = screen.id;
  const categoryId = ids['masters/seat-categories'];
  const draft = await as(A.auth, request(app).put(`${API}/screens/${screen.id}/layouts/draft`)).send({
    rowVersion: null,
    grid: { rows: 1, cols: 4 },
    seats: seats(categoryId),
  });
  const layout = await post(`/screens/${screen.id}/layouts/draft/publish`, {
    rowVersion: draft.body.rowVersion,
  });
  ids.layoutId = layout.id;
  // An open draft too, so the draft routes have a row to protect.
  await as(A.auth, request(app).put(`${API}/screens/${screen.id}/layouts/draft`)).send({
    rowVersion: null,
    grid: { rows: 1, cols: 4 },
    seats: seats(categoryId),
  });
  const seatId = (await get(`/screens/${screen.id}/layouts/${layout.id}`)).body.seats[0].id;
  ids.seatId = seatId;
  const block = await post(`/screens/${screen.id}/seat-blocks`, {
    seatIds: [seatId],
    reason: 'BROKEN',
    fromUtc: new Date(Date.now() + 864e5).toISOString(),
    toUtc: null,
  });
  ids.blockId = block.items[0].id;
  A.show = await showableFilm(app, A.auth, [screen.id], 'XM1');
  ids.movies = A.show.movieId;
  ids.shows = (
    await post('/shows', { ...A.show, prices: [{ seatCategoryId: categoryId, pricePaise: 20000 }] })
  ).id;
  ids['tax/policies'] = (
    await post('/tax/policies', {
      scope: 'INDIA',
      name: 'Cross GST',
      effectiveFromUtc: '2027-04-01T00:00:00Z',
    })
  ).id;
  ids.roles = (
    await post('/roles', { name: `cross_${A.code.replace(/-/g, '_')}`, permissions: { Masters: ['read'] } })
  ).id;
  ids.users = await seedUser(A, `staff-${A.code}@example.test`, 'box_office');
  // A61: a manager of cinema 2 only; the screen is in cinema 1.
  const mgrEmail = `mgr-${A.code}@example.test`;
  await seedUser(A, mgrEmail, 'cinema_manager', [c2.id]);
  A.manager = await login(mgrEmail, 'seeded user passphrase');
});
afterAll(() => closeDb());

/** Spec path → request path with A's ids. */
function urlFor(specPath) {
  const p = specPath.replace(API, '');
  const base = p.match(/^\/((?:masters|tax)\/[a-z-]+|[a-z-]+)\/\{id\}/);
  return p
    .replace('{id}', String(ids[base[1]]))
    .replace('{layoutId}', String(ids.layoutId))
    .replace('{blockId}', String(ids.blockId))
    .replace('{seatId}', String(ids.seatId));
}

// Covered elsewhere, or not a tenant resource by id.
const SKIPPED = {
  '/masters/companies/{id}/documents/{documentId}/download': 'company.int.test.js (needs an uploaded PDF)',
  '/uploads/{entity}': 'not a resource id; upload.routes.test.js',
  '/masters/seat-categories/{id}/icon': 'seatCategoryIcon.int.test.js (multipart + If-Match)',
  '/masters/film-territories/{id}/states':
    'a shared territory, each company its own mapping: masters.int.test.js (D101)',
  '/address/pincodes/{pin}':
    'a PIN of the shared address list, the same for every company: address.int.test.js (D103)',
  '/movies/{id}/certificate/download': 'movies.int.test.js (needs an uploaded PDF)',
  '/bookings/{id}': 'bookings.int.test.js (needs a sale)',
  '/refunds/{id}/retry': 'bookings.int.test.js (needs a refund that failed)',
  '/refunds/{id}/settle-outside': 'bookings.int.test.js (needs a refund that failed)',
  '/messages/{kind}': 'no id of a company in it; the booking emails test below',
  '/messages/{kind}/preview': 'the booking emails test below (the company is in the query)',
};
const isMatrixPath = (p) =>
  p.includes('{') && !p.startsWith('/global-masters/') && !p.startsWith('/platform/') && !SKIPPED[p];

/** The open draft's rowVersion (the draft has no GET of its own; it is in the versions list). */
async function draftRowVersion() {
  const list = await get(`/screens/${ids.screens}/layouts`);
  return list.body.items.find((l) => l.status === 'DRAFT').rowVersion;
}

/** A body that passes validation for B, built from what A can read (unknown keys are stripped). */
async function bodyFor(method, specPath, url) {
  const p = specPath.replace(API, '');
  const parent = url.replace(
    /\/(activate|deactivate|change-key|publish|copy|reset-password|release|open|take-off-sale|close|cancel|sales|codes|unschedule|draft.*|roles|cinemas|seat-blocks.*)$/,
    '',
  );
  const rowVersion = async (u) => (await get(u)).body.rowVersion ?? null;
  if (p.endsWith('/rebates'))
    return { rowVersion: await rowVersion(parent), items: [], correctPastBookings: false };
  if (p.endsWith('/classification')) {
    const [g] = await sql(
      `SELECT (SELECT TOP 1 Id FROM dbo.Language WHERE IsActive = 1) AS languageId,
              (SELECT TOP 1 Id FROM dbo.Genre WHERE IsActive = 1) AS genreId,
              (SELECT TOP 1 Id FROM dbo.MovieFormat WHERE IsActive = 1) AS movieFormatId`,
    );
    return {
      rowVersion: await rowVersion(parent),
      languageIds: [g.languageId],
      genreIds: [g.genreId],
      movieFormatIds: [g.movieFormatId],
      soundFormatIds: [],
    };
  }
  if (p.endsWith('/layouts/draft/publish')) return { rowVersion: await draftRowVersion() };
  if (p.endsWith('/layouts/draft') && method === 'put')
    return { rowVersion: null, grid: { rows: 1, cols: 4 }, seats: seats(ids['masters/seat-categories']) };
  if (p.endsWith('/seat-blocks') && method === 'post')
    return {
      seatIds: [ids.seatId],
      reason: 'BROKEN',
      fromUtc: new Date(Date.now() + 5 * 864e5).toISOString(),
      toUtc: null,
    };
  if (p.endsWith('/seat-blocks/release')) return { blockIds: [ids.blockId] };
  if (p.endsWith('/release')) return {};
  if (p.endsWith('/reset-password'))
    return { rowVersion: await rowVersion(parent), newPassword: 'a passphrase for the matrix' };
  if (p.endsWith('/change-key')) return { rowVersion: await rowVersion(parent), secretKey: 'the-other-key' };
  if (p.endsWith('/sales')) return { rowVersion: await rowVersion(parent) };
  if (p.endsWith('/codes')) return { rowVersion: await rowVersion(parent), codeCount: 1 };
  if (p.endsWith('/copy')) return { name: 'Copy' };
  if (p.endsWith('/roles') && p.startsWith('/users'))
    return { rowVersion: await rowVersion(parent), roleIds: [] };
  if (p.endsWith('/cinemas') && p.startsWith('/users'))
    return { rowVersion: await rowVersion(parent), cinemaIds: [] };
  if (method === 'post') return { rowVersion: await rowVersion(parent) };
  // PUT: A's own view of the same resource is a valid body.
  return (await get(url)).body;
}

const MATRIX = Object.entries(spec.paths)
  .filter(([p]) => isMatrixPath(p.replace(API, '')))
  .flatMap(([p, ops]) =>
    Object.keys(ops)
      .filter((m) => ['get', 'put', 'post', 'delete'].includes(m))
      .map((m) => [m.toUpperCase(), p.replace(API, ''), m]),
  );

test('the matrix covers every tenant path with a parameter', () => {
  const all = Object.keys(spec.paths)
    .map((p) => p.replace(API, ''))
    .filter((p) => p.includes('{') && !p.startsWith('/global-masters/') && !p.startsWith('/platform/'));
  expect(MATRIX.length).toBeGreaterThan(90);
  expect(all.filter((p) => !SKIPPED[p] && !MATRIX.some(([, q]) => q === p))).toEqual([]);
});

test.each(MATRIX)("%s %s: tenant B → 404 and tenant A's row is unchanged", async (_, specPath, method) => {
  const url = urlFor(specPath);
  const readable = spec.paths[`${API}${specPath}`].get ? url : null;
  const before = readable && (await get(readable)).body;
  const body = method === 'get' ? undefined : await bodyFor(method, specPath, url);
  let req = as(B.auth, request(app)[method](`${API}${url}`));
  if (method === 'delete')
    req = req.query({
      rowVersion: specPath.endsWith('/layouts/draft')
        ? await draftRowVersion()
        : (await get(url)).body.rowVersion,
    });
  const res = body === undefined ? await req : await req.send(body);
  expect({ status: res.status, code: res.body.error && res.body.error.code }).toEqual({
    status: 404,
    code: 'NOT_FOUND',
  });
  if (readable) expect((await get(readable)).body).toEqual(before);
});

test("shows: B gets 404 for A's schedule, and A's rows in a body of B's are unknown", async () => {
  const day = A.show.businessDate;
  const schedule = `${API}/shows?cinemaId=${ids.cinemas}&fromDate=${day}&toDate=${day}`;
  expect((await as(A.auth, request(app).get(schedule))).body.total).toBe(1);
  expect((await as(B.auth, request(app).get(schedule))).status).toBe(404);

  // B's own company, cinema, screen and film; one of A's ids at a time.
  const company = await post(
    '/masters/companies',
    { name: 'B Co', shortName: 'B', companyType: 'PRIVATE_LIMITED', pan: 'CROSS0002X' },
    B.auth,
  );
  const cinema = await post(
    '/cinemas',
    {
      companyId: company.id,
      code: 'BC1',
      name: 'Cinema B',
      stateId: geo.StateId,
      cityId: geo.CityId,
      addressLine1: 'Main Road',
      timeZoneId: geo.TimeZoneId,
    },
    B.auth,
  );
  const screen = await post(
    '/screens',
    { cinemaId: cinema.id, code: 'S1', name: 'Screen', screenType: 'STANDARD' },
    B.auth,
  );
  const own = await showableFilm(app, B.auth, [screen.id], 'BM1');
  for (const [extra, path] of [
    [{ screenId: ids.screens }, 'body.screenId'],
    [{ movieId: ids.movies }, 'body.movieId'],
    [
      { prices: [{ seatCategoryId: ids['masters/seat-categories'], pricePaise: 100 }] },
      'body.prices.0.seatCategoryId',
    ],
    [
      { salesChannels: [{ salesChannelId: ids['masters/sales-channels'], isOpen: true }] },
      'body.salesChannels.0.salesChannelId',
    ],
  ]) {
    const res = await as(B.auth, request(app).post(`${API}/shows`)).send({ ...own, ...extra });
    expect([res.status, (res.body.error.details || []).map((d) => d.path)]).toEqual([400, [path]]);
  }
  await post('/shows', own, B.auth);
  // Nor can a voucher of B be limited to something of A.
  for (const [key, id] of [
    ['cinemaIds', ids.cinemas],
    ['movieIds', ids.movies],
    ['seatCategoryIds', ids['masters/seat-categories']],
  ]) {
    const res = await as(B.auth, request(app).post(`${API}/vouchers`)).send({ ...VOUCHER, [key]: [id] });
    expect([res.status, (res.body.error.details || []).map((d) => d.path)]).toEqual([400, [`body.${key}.0`]]);
  }
});

test('A61: a manager restricted to another cinema gets 404 for the layout, taking it back and the block releases', async () => {
  const S = `${API}/screens/${ids.screens}`;
  expect((await as(A.manager, request(app).get(`${S}/layouts/${ids.layoutId}`))).status).toBe(404);
  const release = await as(A.manager, request(app).post(`${S}/seat-blocks/${ids.blockId}/release`)).send({});
  expect(release.status).toBe(404);
  const many = await as(A.manager, request(app).post(`${S}/seat-blocks/release`)).send({
    blockIds: [ids.blockId],
  });
  expect(many.status).toBe(404);
  const { rowVersion } = (await get(`/screens/${ids.screens}/layouts/${ids.layoutId}`)).body;
  const back = await as(A.manager, request(app).post(`${S}/layouts/${ids.layoutId}/unschedule`)).send({
    rowVersion,
  });
  expect(back.status).toBe(404);
  // The tenant admin still sees both: the 404 is the cinema scope, not a missing row.
  expect((await get(`/screens/${ids.screens}/layouts/${ids.layoutId}`)).status).toBe(200);
  const blocks = await get(`/screens/${ids.screens}/seat-blocks?active=true`);
  expect(blocks.body.items.map((b) => b.id)).toContain(ids.blockId);
});

describe('G11: every write is audited', () => {
  const WRITES = ['post', 'put', 'patch', 'delete'];
  const NOT_AUDITED = {
    'POST /tax/simulate': 'reads only',
    'POST /refunds/{id}/retry': 'audited: bookings.int.test.js (needs a refund that failed)',
    'POST /refunds/{id}/settle-outside': 'audited: bookings.int.test.js (needs a refund that failed)',
    'POST /tax/breakup': 'reads only',
    'POST /uploads/{entity}': 'stores a file; the save that attaches it is audited',
    'POST /auth/login': 'security events, written by auth.service (backoffice.int.test.js)',
    'POST /auth/refresh': 'security events, written by auth.service (backoffice.int.test.js)',
    'POST /auth/logout': 'security events, written by auth.service (backoffice.int.test.js)',
    'POST /auth/change-password': 'security events, written by auth.service (backoffice.int.test.js)',
  };
  const ALL = Object.entries(spec.paths).flatMap(([p, ops]) =>
    WRITES.filter((m) => ops[m]).map((m) => `${m.toUpperCase()} ${p.replace(API, '')}`),
  );
  /** operation → request id of a successful call */
  const done = new Map();

  /** Send a write that must succeed, and remember its request id. `customise` adds headers or a file. */
  async function write(method, specPath, body, { auth = A.auth, url = urlFor(specPath), customise } = {}) {
    let req = as(auth, request(app)[method](`${API}${url}`));
    if (customise) req = customise(req);
    const res = body === undefined ? await req : await req.send(body);
    const op = `${method.toUpperCase()} ${specPath}`;
    if (res.status < 200 || res.status > 299)
      throw new Error(`${op}: ${res.status} ${JSON.stringify(res.body)}`);
    done.set(op, res.headers['x-request-id']);
    return res.body;
  }
  const create = (specPath, body, auth) => write('post', specPath, body, { auth, url: specPath });
  const rv = async (path, auth) => (await get(path, auth)).body.rowVersion;
  const put = async (specPath) => write('put', specPath, await bodyFor('put', specPath, urlFor(specPath)));

  test('tenant creates', async () => {
    for (const [key, body] of Object.entries(MASTERS)) {
      const row = await create(`/masters/${key}`, { ...body(geo), code: 'AUDIT', name: `Audit ${key}` });
      // unreferenced, so its deactivation below is never refused as IN_USE
      ids[`masters/${key}`] = row.id;
    }
    const company = await create('/masters/companies', {
      name: 'Audit Co',
      shortName: 'AC',
      companyType: 'PRIVATE_LIMITED',
      pan: 'AUDIT0001X',
    });
    const brand = await create('/masters/brands', { companyId: company.id, code: 'AB', name: 'Audit brand' });
    const cinema = await create('/cinemas', {
      companyId: company.id,
      code: 'AUD',
      name: 'Audit cinema',
      stateId: geo.StateId,
      cityId: geo.CityId,
      addressLine1: 'Main Road',
      timeZoneId: geo.TimeZoneId,
    });
    await create('/screens', { cinemaId: ids.cinemas, code: 'S9', name: 'Audit', screenType: 'STANDARD' });
    await create('/movies', {
      code: 'AUD',
      title: 'Audit film',
      durationMinutes: 100,
      censorRatingId: geo.CensorRatingId,
      releaseDate: '2027-01-01',
      filmType: 'OTHERS',
    });
    await create('/shows', { ...A.show, time: '18:00', isSpecialShow: true });
    await create('/roles', {
      name: `audit_${suffix().replace(/-/g, '_')}`,
      permissions: { Masters: ['read'] },
    });
    await create('/users', {
      email: `audit-${suffix()}@example.test`,
      name: 'Audit user',
      password: 'an audit passphrase',
    });
    await create('/tax/show-tax-rules', {
      cinemaId: cinema.id,
      amountPaise: 1000,
      effectiveFromUtc: '2027-04-01T00:00:00Z',
    });
    await create('/tax/policies', {
      scope: 'STATE',
      stateId: geo.StateId,
      name: 'Audit state',
      effectiveFromUtc: '2027-04-01T00:00:00Z',
    });
    // Nothing else uses these, so they can be deactivated children first.
    Object.assign(ids, {
      'masters/companies': company.id,
      'masters/brands': brand.id,
      cinemas: cinema.id,
    });
  });

  test('payment account: add, change the key, stop and start', async () => {
    const account = '/payment-accounts/{id}';
    const act = async (name, extra) =>
      write('post', `${account}/${name}`, {
        rowVersion: await rv(`/payment-accounts/${ids['payment-accounts']}`),
        ...extra,
      });
    await create('/payment-accounts', { companyId: null, appId: 'ALL', secretKey: 'for-all-of-them' });
    await act('change-key', { secretKey: 'a-new-key' });
    await act('deactivate');
    await act('activate');
  });

  test('voucher: add, change, more codes, stop and start', async () => {
    const act = async (name) =>
      write(
        'post',
        `/vouchers/{id}/${name}`,
        await bodyFor('post', `${API}/vouchers/{id}/${name}`, urlFor(`/vouchers/{id}/${name}`)),
      );
    await create('/vouchers', { ...VOUCHER, name: 'Audit voucher' });
    await put('/vouchers/{id}');
    await act('codes');
    await act('deactivate');
    await act('activate');
  });

  test('booking emails: a switch reaches only the own company, a preview only its own companies', async () => {
    const other = (await get('/messages', B.auth)).body;
    await write('put', '/messages/{kind}', { enabled: false }, { url: '/messages/BOOKING_CONFIRMED' });
    expect((await get('/messages')).body).not.toEqual(other);
    expect((await get('/messages', B.auth)).body).toEqual(other);
    const [mine] = (await get('/masters/companies')).body.items;
    expect((await get(`/messages/BOOKING_CONFIRMED/preview?companyId=${mine.id}`)).status).toBe(200);
    expect((await get(`/messages/BOOKING_CONFIRMED/preview?companyId=${mine.id}`, B.auth)).status).toBe(404);
  });

  test('settings: each company saves its own', async () => {
    const other = (await get('/settings', B.auth)).body;
    const mine = (await get('/settings')).body;
    // B's version of B's settings says nothing about A's: a save can only reach the caller's own.
    const wrong = await as(A.auth, request(app).put(`${API}/settings`)).send(other);
    expect([wrong.status, wrong.body.error.code]).toEqual([409, 'STALE_WRITE']);
    await write('put', '/settings', { ...mine, holdMinutes: mine.holdMinutes + 1 }, { url: '/settings' });
    expect((await get('/settings', B.auth)).body).toEqual(other);
  });

  test('shows: edit, open, sell, close and cancel', async () => {
    const show = '/shows/{id}';
    const act = async (name) =>
      write('post', `${show}/${name}`, { rowVersion: await rv(`/shows/${ids.shows}`) });
    await put(show);
    await act('open');
    await write('put', `${show}/sales`, { rowVersion: await rv(`/shows/${ids.shows}`), salesChannels: [] });
    await act('take-off-sale');
    await create('/shows/open', {
      shows: [{ id: ids.shows, rowVersion: await rv(`/shows/${ids.shows}`) }],
    });
    const day = (n) => new Date(Date.parse(A.show.businessDate) + n * 864e5).toISOString().slice(0, 10);
    await create('/shows/copy', { showIds: [ids.shows], dates: [day(1)] });
    await create('/shows/copy-days', {
      cinemaId: (await get(`/shows/${ids.shows}`)).body.cinemaId,
      fromDate: A.show.businessDate,
      dates: [day(2)],
    });
    await act('close');
    await act('cancel');
  });

  test('screens: tabs, seat blocks, icon and the layout draft', async () => {
    const screen = `/screens/${ids.screens}`;
    await put('/screens/{id}/formats');
    await put('/screens/{id}/online-seat-rules');
    await write('post', '/screens/{id}/seat-blocks/{blockId}/release', {});
    const block = '/screens/{id}/seat-blocks';
    const made = await write('post', block, await bodyFor('post', block, urlFor(block)));
    // a layout is only published once no block is active
    await write('post', '/screens/{id}/seat-blocks/release', { blockIds: [made.items[0].id] });

    const draft = async (rowVersion) => ({
      rowVersion,
      grid: { rows: 1, cols: 4 },
      seats: seats(ids['masters/seat-categories']),
    });
    await write('put', '/screens/{id}/layouts/draft', await draft(await draftRowVersion()));
    await write('post', '/screens/{id}/layouts/draft/publish', { rowVersion: await draftRowVersion() });
    await as(A.auth, request(app).put(`${API}${screen}/layouts/draft`)).send(await draft(null));
    const rowVersion = await draftRowVersion();
    await write('delete', '/screens/{id}/layouts/draft', undefined, {
      customise: (req) => req.query({ rowVersion }),
    });

    // a version that starts later can be taken back
    await as(A.auth, request(app).put(`${API}${screen}/layouts/draft`)).send(await draft(null));
    const later = await post(`${screen}/layouts/draft/publish`, {
      rowVersion: await draftRowVersion(),
      effectiveFrom: new Date(Date.now() + 9 * 864e5).toISOString().slice(0, 10),
    });
    const inUse = ids.layoutId;
    ids.layoutId = later.id;
    await write('post', '/screens/{id}/layouts/{layoutId}/unschedule', { rowVersion: later.rowVersion });
    ids.layoutId = inUse;

    const icon = '/masters/seat-categories/{id}/icon';
    ids['masters/seat-categories'] = (
      await post('/masters/seat-categories', { ...MASTERS['seat-categories'](), code: 'ICON', name: 'Icon' })
    ).id;
    const category = `/masters/seat-categories/${ids['masters/seat-categories']}`;
    const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#ff8800' } })
      .png()
      .toBuffer();
    const match = await rv(category);
    await write('put', icon, undefined, {
      customise: (req) => req.set('If-Match', match).attach('file', png, 'seat.png'),
    });
    const next = await rv(category);
    await write('delete', icon, undefined, { customise: (req) => req.set('If-Match', next) });
  });

  test('tax policy: edit, publish, copy, discard', async () => {
    const body = await bodyFor('put', '/tax/policies/{id}', urlFor('/tax/policies/{id}'));
    const saved = await write('put', '/tax/policies/{id}', {
      ...body,
      slabs: [{ fromPaise: 0, toPaise: null, cgstBp: 900, sgstBp: 900 }],
    });
    await write('post', '/tax/policies/{id}/publish', { rowVersion: saved.rowVersion });
    const copy = await write('post', '/tax/policies/{id}/copy', {});
    ids['tax/policies'] = copy.id;
    await write('delete', '/tax/policies/{id}', undefined, {
      customise: (req) => req.query({ rowVersion: copy.rowVersion }),
    });
  });

  test('every other tenant edit, then deactivate (children first) and activate', async () => {
    await write('post', '/users/{id}/reset-password', {
      rowVersion: await rv(`/users/${ids.users}`),
      newPassword: 'a passphrase an admin set',
    });
    // a real change: saving the same list again writes nothing, so it has nothing to audit
    await write('put', '/users/{id}/cinemas', {
      rowVersion: await rv(`/users/${ids.users}`),
      cinemaIds: [ids.cinemas],
    });
    const rest = MATRIX.map(([, p, m]) => [m, p]).filter(([m, p]) => !done.has(`${m.toUpperCase()} ${p}`));
    for (const [m, p] of rest) if (m === 'put') await put(p);
    await put('/masters/film-territories/{id}/states'); // not in MATRIX: the territory is shared
    // A future show keeps its film and screen in use (cancelling comes with opening shows).
    await withSystemContext('test:cancel-shows', () =>
      sql("UPDATE dbo.Show SET Status = 'CANCELLED', CancelledAtUtc = SYSUTCDATETIME() WHERE TenantId = :t", {
        t: A.id,
      }),
    );
    const first = ['/movies', '/screens', '/cinemas', '/masters/brands', '/masters/companies'];
    const rank = (p) =>
      (first.findIndex((f) => p.startsWith(`${f}/`)) + first.length + 1) % (first.length + 1);
    const offs = rest.filter(([, p]) => p.endsWith('/deactivate')).sort(([, a], [, b]) => rank(a) - rank(b));
    for (const [, p] of offs)
      await write('post', p, { rowVersion: await rv(urlFor(p).replace(/\/deactivate$/, '')) });
    for (const [, p] of offs.reverse()) {
      const on = p.replace(/\/deactivate$/, '/activate');
      await write('post', on, { rowVersion: await rv(urlFor(on).replace(/\/activate$/, '')) });
    }
    const role = await rv(`/roles/${ids.roles}`);
    await write('delete', '/roles/{id}', undefined, { customise: (req) => req.query({ rowVersion: role }) });
  });

  test('platform: tenants and every global master', async () => {
    const tag = suffix()
      .replace(/[^a-z0-9]/gi, '')
      .slice(-8)
      .toUpperCase();
    const adminEmail = `aud-${tag.toLowerCase()}@example.test`;
    const tenant = await create(
      '/platform/tenants',
      {
        code: `aud-${tag.toLowerCase()}`,
        name: 'Audit tenant',
        admin: { email: adminEmail, name: 'Admin', password: 'a first admin passphrase' },
      },
      platform,
    );
    await write(
      'post',
      '/platform/tenants/{id}/admin-password',
      { email: adminEmail, newPassword: 'a second admin passphrase' },
      { auth: platform, url: `/platform/tenants/${tenant.id}/admin-password` },
    );
    // Values no existing row uses, so the test can be repeated on the same database.
    const taken = async (path, field) => {
      const seen = new Set();
      for (let page = 1, more = true; more; page += 1) {
        const { items, total } = (await get(`${path}?pageSize=100&page=${page}`, platform)).body;
        items.forEach((i) => seen.add(i[field]));
        more = page * 100 < total;
      }
      return seen;
    };
    const AZ = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    const pairs = AZ.flatMap((a) => AZ.map((b) => a + b));
    const free = (list, seen) => list.find((v) => !seen.has(v));
    const M = '/platform/masters';
    const iso2 = free(pairs, await taken(`${M}/countries`, 'iso2'));
    const iso3 = free(
      pairs.map((x) => `Q${x}`),
      await taken(`${M}/countries`, 'iso3'),
    );
    const currency = free(
      pairs.map((x) => `Q${x}`),
      await taken(`${M}/currencies`, 'code'),
    );
    const language = free(
      pairs.map((x) => `q${x.toLowerCase()}`),
      await taken(`${M}/languages`, 'code'),
    );
    const zone = free(Intl.supportedValuesOf('timeZone'), await taken(`${M}/time-zones`, 'ianaName'));
    const orders = Array.from({ length: 5000 }, (_, i) => i + 100);
    const displayOrder = free(orders, await taken(`${M}/cinema-grades`, 'displayOrder'));
    const name = `Audit ${tag}`;
    const named = { code: tag, name };
    const made = {};
    const bodies = {
      currencies: () => ({ code: currency, name, symbol: 'Q' }),
      'time-zones': () => ({
        ianaName: zone,
        displayName: name,
        abbreviation: 'TST',
        windowsZoneId: name,
        utcOffsetMinutes: 0,
      }),
      countries: () => ({
        name,
        iso2,
        iso3,
        phoneCode: '+999',
        currencyId: made.currencies,
        timeZoneId: made['time-zones'],
      }),
      states: () => ({ countryId: made.countries, name, code: tag }),
      cities: () => ({ stateId: made.states, name }),
      'censor-ratings': () => ({ countryId: made.countries, ...named }),
      genres: () => ({ name }),
      languages: () => ({ code: language, name }),
      'units-of-measure': () => ({ ...named, dimension: 'COUNT' }),
      banks: () => named,
      'film-industries': () => named,
      'movie-formats': () => named,
      'payment-gateways': () => named,
      'projection-types': () => named,
      'sound-formats': () => named,
      'cinema-tiers': () => named,
      'cinema-grades': () => ({ ...named, displayOrder }),
      'cinema-territories': () => named,
      'film-territories': () => named,
      'payment-modes': () => ({ ...named, allowOffline: true }),
      'business-hours': () => ({ ...named, startTime: '04:00' }),
      modules: () => ({ ...named, displayOrder }),
    };
    for (const [key, body] of Object.entries(bodies)) {
      const made1 = await create(`${M}/${key}`, body(), platform);
      made[key] = made1.id;
      const url = `${M}/${key}/${made1.id}`;
      const send = async (method, tail) =>
        write(method, `${M}/${key}/{id}${tail}`, (await get(url, platform)).body, {
          auth: platform,
          url: `${url}${tail}`,
        });
      await send('put', '');
      await send('post', '/deactivate');
      await send('post', '/activate');
    }
    // Leave no active test rows in the shared masters: children before their parents.
    for (const key of Object.keys(bodies).reverse()) {
      const url = `${M}/${key}/${made[key]}`;
      await post(`${url}/deactivate`, { rowVersion: await rv(url, platform) }, platform);
    }
  });

  test('every write in the spec ran, and each left an audit row with its request id', async () => {
    expect(Object.keys(NOT_AUDITED).filter((op) => !ALL.includes(op))).toEqual([]);
    const expected = ALL.filter((op) => !NOT_AUDITED[op]);
    expect(expected.filter((op) => !done.has(op))).toEqual([]);
    const rows = await withSystemContext('test:audit-coverage', () =>
      sql('SELECT DISTINCT RequestId FROM dbo.AuditLog WHERE RequestId IN (:requestIds)', {
        requestIds: [...done.values()],
      }),
    );
    const audited = new Set(rows.map((r) => r.RequestId));
    expect(expected.filter((op) => !audited.has(done.get(op)))).toEqual([]);
  });
});
