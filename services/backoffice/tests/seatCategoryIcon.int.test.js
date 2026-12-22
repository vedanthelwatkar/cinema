'use strict';
// Seat-category icon on real SQL Server (scope v2, D80): stored in the database as a 128×128
// WebP, served with an ETag, written compare-and-set on the category's rowVersion (If-Match),
// audited, and invisible to another tenant (404 on read, write and delete). The generic
// cross-tenant matrix skips these routes (multipart + If-Match) and points here.
const request = require('supertest');
const sharp = require('sharp');
const { closeDb, withSystemContext } = require('@cbp/db');
const { setup, sql } = require('./intSetup');

const API = '/api/admin';
let app;
let A;
let B;
let png;
let category;
const as = (auth, req) => req.set('Authorization', auth);
const url = (id) => `${API}/masters/seat-categories/${id}/icon`;
const current = async (auth = A.auth) =>
  (await as(auth, request(app).get(`${API}/masters/seat-categories/${category}`))).body;

beforeAll(async () => {
  ({
    app,
    tenants: [A, B],
  } = await setup(2));
  png = await sharp({ create: { width: 300, height: 200, channels: 4, background: '#ff8800' } })
    .png()
    .toBuffer();
  const res = await as(A.auth, request(app).post(`${API}/masters/seat-categories`)).send({
    code: 'ICON',
    name: 'Icon test',
    colorHex: '#FF8800',
  });
  expect(res.status).toBe(201);
  category = res.body.id;
  expect(res.body).toMatchObject({ showOnline: true, iconSha256: null });
});
afterAll(() => closeDb());

test('upload → 128×128 WebP in the database, ETag = iconSha256, 304 on a match, audited', async () => {
  const before = await current();
  const put = await as(A.auth, request(app).put(url(category)))
    .set('If-Match', `"${before.rowVersion}"`)
    .attach('file', png, 'seat.png');
  expect(put.status).toBe(200);
  expect(put.body.iconSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(put.body.rowVersion).not.toBe(before.rowVersion);

  const got = await as(A.auth, request(app).get(url(category)))
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  expect(got.status).toBe(200);
  expect(got.headers['content-type']).toMatch(/^image\/webp/);
  expect(got.headers.etag).toBe(`"${put.body.iconSha256}"`);
  const meta = await sharp(got.body).metadata();
  expect(meta).toMatchObject({ format: 'webp', width: 128, height: 128 });

  const again = await as(A.auth, request(app).get(url(category))).set('If-None-Match', got.headers.etag);
  expect(again.status).toBe(304);

  expect((await current()).iconSha256).toBe(put.body.iconSha256);
  const [log] = await withSystemContext('test:check-icon-audit', () =>
    sql(
      `SELECT COUNT(*) AS n FROM dbo.AuditLog WHERE TenantId = :t AND Action = 'SEAT_CATEGORY_ICON_SET' AND EntityId = :id`,
      { t: A.id, id: String(category) },
    ),
  );
  expect(log.n).toBe(1);
});

test('a stale or missing If-Match is refused; a non-image is 415; the icon is unchanged', async () => {
  const before = await current();
  const stale = await as(A.auth, request(app).put(url(category)))
    .set('If-Match', '"AAAAAAAAB9E="')
    .attach('file', png, 'seat.png');
  expect(stale.status).toBe(409);
  const missing = await as(A.auth, request(app).put(url(category))).attach('file', png, 'seat.png');
  expect({ status: missing.status, code: missing.body.error.code }).toEqual({
    status: 400,
    code: 'VALIDATION_ERROR',
  });
  const text = await as(A.auth, request(app).put(url(category)))
    .set('If-Match', before.rowVersion)
    .attach('file', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'.padEnd(64)), 'seat.svg');
  expect(text.status).toBe(415);
  expect(await current()).toEqual(before);
});

test('tenant B gets 404 on read, write and delete, and A’s icon is unchanged', async () => {
  const before = await current();
  const read = await as(B.auth, request(app).get(url(category)));
  const write = await as(B.auth, request(app).put(url(category)))
    .set('If-Match', before.rowVersion)
    .attach('file', png, 'seat.png');
  const del = await as(B.auth, request(app).delete(url(category))).set('If-Match', before.rowVersion);
  for (const res of [read, write, del])
    expect({ status: res.status, code: res.body.error && res.body.error.code }).toEqual({
      status: 404,
      code: 'NOT_FOUND',
    });
  expect(await current()).toEqual(before);
});

test('remove → no icon (GET 404), iconSha256 null; show-online can be turned off', async () => {
  const before = await current();
  const del = await as(A.auth, request(app).delete(url(category))).set('If-Match', before.rowVersion);
  expect(del.status).toBe(200);
  expect(del.body.iconSha256).toBeNull();
  expect((await as(A.auth, request(app).get(url(category)))).status).toBe(404);

  const now = await current();
  const upd = await as(A.auth, request(app).put(`${API}/masters/seat-categories/${category}`)).send({
    code: now.code,
    name: now.name,
    colorHex: now.colorHex,
    sortOrder: now.sortOrder,
    showOnline: false,
    rowVersion: now.rowVersion,
  });
  expect(upd.status).toBe(200);
  expect(upd.body).toMatchObject({ showOnline: false, iconSha256: null });
});
