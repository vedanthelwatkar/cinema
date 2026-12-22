'use strict';
// A62: tenant B gets 404 on every by-id route of tenant A's data, on real SQL Server with RLS on.
// The matrix comes from the OpenAPI spec: every tenant path with a path parameter, every method,
// with a body that passes validation (so the 404 comes from the tenant check, not a 400), and A's
// rows read back unchanged afterwards. A path missing from the matrix fails the last test unless
// SKIPPED names where it is covered. A61: a cinema-restricted manager gets 404 for a layout and a
// seat-block release on a screen outside their cinemas.
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { closeDb, withSystemContext } = require('@cbp/db');
const { setup, sql } = require('./intSetup');
const spec = require('../../../openapi/backoffice.json');

const API = '/api/admin';
let app;
let login;
let A;
let B;
const ids = {};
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
  regions: () => ({ code: 'RG1', name: 'Region' }),
  territories: (geo) => ({ code: 'TR1', name: 'Territory', stateId: geo.StateId }),
  'film-territories': () => ({ code: 'FT1', name: 'Film territory' }),
  'cinema-types': () => ({ code: 'CT1', name: 'Type' }),
  'cinema-tiers': () => ({ code: 'TI1', name: 'Tier' }),
  'cinema-ratings': () => ({ code: 'CR1', name: 'Rating' }),
  'payment-modes': () => ({ code: 'PM1', name: 'Mode', modeType: 'ONLINE' }),
  'seat-categories': () => ({ code: 'SC1', name: 'Gold', colorHex: '#FFAA00' }),
  'sales-channels': () => ({ code: 'KIOSK', name: 'Kiosk', channelType: 'OFFLINE' }),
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
    tenants: [A, B],
  } = await setup(2));
  const [geo] = await sql(
    `SELECT TOP 1 c.Id AS CityId, c.StateId, (SELECT TOP 1 Id FROM dbo.TimeZone WHERE IanaName = 'Asia/Kolkata') AS TimeZoneId,
            (SELECT TOP 1 Id FROM dbo.CensorRating WHERE IsActive = 1 ORDER BY Id) AS CensorRatingId
       FROM dbo.City c WHERE c.IsActive = 1 ORDER BY c.Id`,
  );
  for (const [key, body] of Object.entries(MASTERS))
    ids[`masters/${key}`] = (await post(`/masters/${key}`, body(geo))).id;
  const company = await post('/masters/companies', {
    name: 'Cross Co',
    shortName: 'XC',
    companyType: 'PRIVATE_LIMITED',
    pan: 'CROSS0001X',
  });
  ids['masters/companies'] = company.id;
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
  ids.movies = (
    await post('/movies', {
      code: 'XM1',
      title: 'Cross Film',
      durationMinutes: 120,
      censorRatingId: geo.CensorRatingId,
      releaseDate: '2027-01-01',
      filmType: 'HOLLYWOOD',
    })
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
  '/movies/{id}/certificate/download': 'movies.int.test.js (needs an uploaded PDF)',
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
    /\/(activate|deactivate|publish|copy|reset-password|release|draft.*|roles|cinemas|seat-blocks.*)$/,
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
  if (p.endsWith('/release') || p.endsWith('/reset-password')) return {};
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

test('A61: a manager restricted to another cinema gets 404 for the layout and the block release', async () => {
  const S = `${API}/screens/${ids.screens}`;
  expect((await as(A.manager, request(app).get(`${S}/layouts/${ids.layoutId}`))).status).toBe(404);
  const release = await as(A.manager, request(app).post(`${S}/seat-blocks/${ids.blockId}/release`)).send({});
  expect(release.status).toBe(404);
  // The tenant admin still sees both: the 404 is the cinema scope, not a missing row.
  expect((await get(`/screens/${ids.screens}/layouts/${ids.layoutId}`)).status).toBe(200);
  const blocks = await get(`/screens/${ids.screens}/seat-blocks?active=true`);
  expect(blocks.body.items.map((b) => b.id)).toContain(ids.blockId);
});
