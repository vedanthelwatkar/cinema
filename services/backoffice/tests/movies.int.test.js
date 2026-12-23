'use strict';
// Movies against real SQL Server (RLS on): master + every tab round-trips through the real
// tables and constraints; distributor share terms map to the right period; the list query count
// does not grow with page size; another tenant sees nothing; a distributor or person on an
// active movie can't be deactivated.
const fs = require('fs');
const path = require('path');
const { diskPath } = require('./helpers');
const request = require('supertest');
const { closeDb, getSequelize } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { setup, sql } = require('./intSetup');

let app;
let A;
let B;
let g;
let movie;
let env;
const as = (auth, req) => req.set('Authorization', auth);
const BASE = '/api/admin/movies';
const put = (auth, path, body) => as(auth, request(app).put(`${BASE}/${movie.id}/${path}`)).send(body);

beforeAll(async () => {
  ({
    app,
    env,
    tenants: [A, B],
  } = await setup(2));
  [g] = await sql(
    `SELECT (SELECT TOP 1 Id FROM dbo.CensorRating WHERE IsActive = 1 ORDER BY Id) AS CensorRatingId,
            (SELECT TOP 1 Id FROM dbo.Language WHERE IsActive = 1 ORDER BY Id) AS LanguageId,
            (SELECT TOP 1 Id FROM dbo.Genre WHERE IsActive = 1 ORDER BY Id) AS GenreId,
            (SELECT TOP 1 Id FROM dbo.MovieFormat WHERE IsActive = 1 ORDER BY Id) AS MovieFormatId,
            (SELECT TOP 1 Id FROM dbo.SoundFormat WHERE IsActive = 1 ORDER BY Id) AS SoundFormatId`,
  );
  const res = await as(A.auth, request(app).post(BASE)).send({
    code: 'INT1',
    title: 'Integration Film',
    durationMinutes: 142,
    censorRatingId: g.CensorRatingId,
    releaseDate: '2026-12-25',
    filmType: 'HOLLYWOOD',
  });
  expect(res.status).toBe(201);
  movie = res.body;
});
afterAll(() => closeDb());

test('classification and credits round-trip; tenant B → 404', async () => {
  const c = await put(A.auth, 'classification', {
    rowVersion: movie.rowVersion,
    languageIds: [g.LanguageId],
    genreIds: [g.GenreId],
    movieFormatIds: [g.MovieFormatId],
    soundFormatIds: g.SoundFormatId ? [g.SoundFormatId] : [],
  });
  expect(c.status).toBe(200);
  const p = await as(A.auth, request(app).post('/api/admin/masters/people')).send({
    code: 'P1',
    name: 'Lead Actor',
  });
  expect(p.status).toBe(201);
  const cr = await put(A.auth, 'credits', {
    rowVersion: c.body.rowVersion,
    items: [{ personId: p.body.id, creditType: 'ACTOR', characterName: 'Hero' }],
  });
  expect(cr.status).toBe(200);
  expect(cr.body.items[0]).toMatchObject({ personName: 'Lead Actor', characterName: 'Hero' });
  movie.rowVersion = cr.body.rowVersion;
  expect((await as(B.auth, request(app).get(`${BASE}/${movie.id}/credits`))).status).toBe(404);
  const deact = await as(A.auth, request(app).post(`/api/admin/masters/people/${p.body.id}/deactivate`)).send(
    {
      rowVersion: p.body.rowVersion,
    },
  );
  expect(deact.status).toBe(409);
});

test('distributors: share terms land on the right period; distributor on an active movie stays active', async () => {
  const d = await as(A.auth, request(app).post('/api/admin/masters/distributors')).send({
    code: 'D1',
    name: 'Dist One',
  });
  const t1 = await as(A.auth, request(app).post('/api/admin/masters/film-territories')).send({
    code: 'MUM',
    name: 'Mumbai',
  });
  const t2 = await as(A.auth, request(app).post('/api/admin/masters/film-territories')).send({
    code: 'DEL',
    name: 'Delhi',
  });
  const r = await put(A.auth, 'distributors', {
    rowVersion: movie.rowVersion,
    items: [
      {
        distributorId: d.body.id,
        filmTerritoryId: t1.body.id,
        fromDate: '2026-12-25',
        toDate: '2027-01-31',
        shares: [
          { weekNo: 1, shareBp: 5000 },
          { weekNo: 2, shareBp: 4000 },
        ],
      },
      {
        distributorId: d.body.id,
        filmTerritoryId: t2.body.id,
        fromDate: '2026-12-25',
        shares: [{ weekNo: 0, shareBp: 4500 }],
      },
    ],
  });
  expect(r.status).toBe(200);
  const byTerritory = Object.fromEntries(r.body.items.map((x) => [x.filmTerritoryName, x.shares]));
  expect(byTerritory).toEqual({
    Mumbai: [
      { weekNo: 1, shareBp: 5000 },
      { weekNo: 2, shareBp: 4000 },
    ],
    Delhi: [{ weekNo: 0, shareBp: 4500 }],
  });
  movie.rowVersion = r.body.rowVersion;
  const deact = await as(
    A.auth,
    request(app).post(`/api/admin/masters/distributors/${d.body.id}/deactivate`),
  ).send({
    rowVersion: d.body.rowVersion,
  });
  expect(deact.status).toBe(409);
});

test('media: https trailer saved on the movie; sales channels and cinema intervals round-trip', async () => {
  const m = await put(A.auth, 'media', {
    rowVersion: movie.rowVersion,
    trailerUrl: 'https://www.youtube.com/watch?v=abc123',
    items: [],
  });
  expect(m.status).toBe(200);
  const sc = await as(A.auth, request(app).get(`${BASE}/${movie.id}/sales-channels`));
  expect(sc.body.items.length).toBeGreaterThanOrEqual(5);
  expect(sc.body.items.every((c) => c.isAllowed)).toBe(true);
  const bms = sc.body.items.find((c) => c.code === 'BMS');
  const s = await put(A.auth, 'sales-channels', {
    rowVersion: m.body.rowVersion,
    items: [{ salesChannelId: bms.salesChannelId, isAllowed: false }],
  });
  expect(s.status).toBe(200);
  expect(s.body.items.find((c) => c.code === 'BMS').isAllowed).toBe(false);
  const ci = await put(A.auth, 'cinema-intervals', { rowVersion: s.body.rowVersion, items: [] });
  expect(ci.status).toBe(200);
  const [row] = await sql('SELECT COUNT(*) AS n FROM dbo.Movie WHERE Id = :id', { id: movie.id });
  expect(row.n).toBe(0); // RLS: no tenant session context outside a request → nothing visible
});

test('list query count does not grow with page size', async () => {
  for (let i = 2; i < 6; i += 1)
    await as(A.auth, request(app).post(BASE)).send({
      code: `INT${i}`,
      title: `Film ${i}`,
      durationMinutes: 100,
      censorRatingId: g.CensorRatingId,
      releaseDate: '2027-01-01',
      filmType: 'OTHERS',
    });
  const counter = startQueryCounter(getSequelize());
  const small = await as(A.auth, request(app).get(`${BASE}?pageSize=1`));
  const smallCount = counter.count;
  counter.reset();
  const big = await as(A.auth, request(app).get(`${BASE}?pageSize=100`));
  const bigCount = counter.stop();
  expect(small.body.items).toHaveLength(1);
  expect(big.body.items).toHaveLength(5);
  expect(bigCount).toBe(smallCount);
  expect((await as(B.auth, request(app).get(BASE))).body.items).toHaveLength(0);
});

test('censor certificate: own PDF attached, downloaded, removed; tenant B → 404 on the download', async () => {
  const mv = await as(A.auth, request(app).post(BASE)).send({
    code: 'CERT1',
    title: 'Certified Film',
    durationMinutes: 120,
    censorRatingId: g.CensorRatingId,
    releaseDate: '2027-01-15',
    filmType: 'OTHERS',
  });
  expect(mv.status).toBe(201);
  const rel = `${A.id}/movie-certificate/${'b'.repeat(32)}.pdf`;
  const abs = diskPath(env, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, '%PDF-1.4 int certificate');
  const url = `${BASE}/${mv.body.id}/certificate`;
  const saved = await as(A.auth, request(app).put(url)).send({
    rowVersion: mv.body.rowVersion,
    certificate: {
      certificateNumber: 'CBFC/123',
      issuedOn: '2026-12-10',
      filePath: rel,
      fileName: 'cert.pdf',
    },
  });
  expect(saved.status).toBe(200);
  expect(saved.body.certificate).toMatchObject({ issuedOn: '2026-12-10', filePath: rel });
  const dl = await as(A.auth, request(app).get(`${url}/download`));
  expect(dl.status).toBe(200);
  expect(dl.headers['content-type']).toBe('application/pdf');
  expect((await as(B.auth, request(app).get(`${url}/download`))).status).toBe(404);
  const removed = await as(A.auth, request(app).put(url)).send({
    rowVersion: saved.body.rowVersion,
    certificate: null,
  });
  expect(removed.status).toBe(200);
  expect(removed.body.certificate).toBeNull();
  expect((await as(A.auth, request(app).get(`${url}/download`))).status).toBe(404);
});
