'use strict';
// Movies (master + tabs), distributors and people through the real app over the fake DB:
// validation (400), permission (403), tenant B → 404, stale rowVersion → 409, refs active,
// distributor periods, media limits and own-tenant images, cinema scope, query counts.
// The same flows against SQL Server: movies.int.test.js.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({
    Movie: { UQ_Movie_TenantId_Code: ['TenantId', 'Code'] },
    Distributor: {
      UQ_Distributor_TenantId_Code: ['TenantId', 'Code'],
      UQ_Distributor_TenantId_Name: ['TenantId', 'Name'],
    },
    Person: { UQ_Person_TenantId_Code: ['TenantId', 'Code'] },
    MovieLanguage: {},
    MovieGenre: {},
    MovieVideoFormat: {},
    MovieSoundFormat: {},
    MovieCredit: {},
    MovieDistributor: {
      UQ_MovieDistributor_TenantId_MovieId_FilmTerritoryId_FromDate: [
        'TenantId',
        'MovieId',
        'FilmTerritoryId',
        'FromDate',
      ],
    },
    MovieShareTerm: {},
    MovieMedia: { UQ_MovieMedia_TenantId_MovieId_FilePath: ['TenantId', 'MovieId', 'FilePath'] },
    MovieSalesChannel: {},
    MovieCinemaSetting: {},
    MovieCertificate: {
      UQ_MovieCertificate_TenantId_MovieId: ['TenantId', 'MovieId'],
      UQ_MovieCertificate_TenantId_FilePath: ['TenantId', 'FilePath'],
    },
    MovieRebate: {},
    Show: {},
    CensorRating: {},
    Language: {},
    Genre: {},
    MovieFormat: {},
    SoundFormat: {},
    FilmTerritory: {},
    SalesChannel: {},
    Cinema: {},
    State: {},
  }),
);
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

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
  ADMIN_B,
  BOX_A,
} = require('./helpers');

const BASE = '/api/admin/movies';
const M = db.__models;
const as = (p, req) => req.set('Authorization', bearer(p));
const HEX = 'ab'.repeat(16);
// a stored image path, with the file planted so the record may name it (A3.6)
const img = (entity, tenant = 10, n = 0) =>
  plantUpload(env, `${tenant}/${entity}/${HEX.slice(0, 30)}${String(n).padStart(2, '0')}-md.webp`);
let rvN = 1;
const rvBuf = () => {
  const b = Buffer.alloc(8);
  b.writeUInt32BE(9000 + rvN++, 4);
  return b;
};
const seed = (r) => ({
  IsActive: true,
  RowVersion: rvBuf(),
  CreatedAtUtc: new Date(),
  UpdatedAtUtc: new Date(),
  ...r,
});

// Box office staff hold no Movies permission.
const READER = BOX_A;

let app;
let env;
beforeEach(() => {
  for (const mdl of Object.values(M)) mdl.rows.length = 0;
  db.__setSql((sql, { replacements: p }, models) => {
    // usedByActiveMovie: link table joined to an active movie of the tenant.
    const active = new Set(
      models.Movie.rows.filter((m) => m.TenantId === p.tenantId && m.IsActive).map((m) => m.Id),
    );
    const link = sql.includes('MovieCredit')
      ? models.MovieCredit.rows.filter((r) => r.PersonId === p.id)
      : models.MovieDistributor.rows.filter((r) => r.DistributorId === p.id);
    return link
      .filter((r) => r.TenantId === p.tenantId && active.has(r.MovieId))
      .map((r) => ({ Id: r.MovieId }));
  });
  audit.mockClear();
  M.State.rows.push(seed({ Id: 27, GstStateCode: '27' }), seed({ Id: 32, GstStateCode: '32' }));
  M.CensorRating.rows.push(seed({ Id: 1, Code: 'U' }), seed({ Id: 2, Code: 'A', IsActive: false }));
  M.Language.rows.push(
    seed({ Id: 1, Code: 'HI' }),
    seed({ Id: 2, Code: 'EN' }),
    seed({ Id: 3, Code: 'XX', IsActive: false }),
  );
  M.Genre.rows.push(seed({ Id: 1, Code: 'DRAMA' }));
  M.MovieFormat.rows.push(seed({ Id: 1, Code: '2D' }));
  M.SoundFormat.rows.push(seed({ Id: 1, Code: 'DOLBY' }));
  M.FilmTerritory.rows.push(
    seed({ Id: 1, Name: 'Mumbai' }),
    seed({ Id: 2, Name: 'Delhi' }),
    seed({ Id: 3, Name: 'Retired', IsActive: false }),
  );
  M.SalesChannel.rows.push(
    seed({ Id: 1, TenantId: 10, Code: 'WEB', Name: 'Web', ChannelType: 'ONLINE' }),
    seed({ Id: 2, TenantId: 10, Code: 'POS', Name: 'Box office', ChannelType: 'OFFLINE' }),
    seed({ Id: 3, TenantId: 10, Code: 'OLD', Name: 'Old', ChannelType: 'ONLINE', IsActive: false }),
    seed({ Id: 4, TenantId: 20, Code: 'BWEB', Name: 'B web', ChannelType: 'ONLINE' }),
  );
  M.Cinema.rows.push(
    seed({ Id: 100, TenantId: 10, Name: 'Andheri' }),
    seed({ Id: 200, TenantId: 10, Name: 'Pune' }),
    seed({ Id: 300, TenantId: 20, Name: 'Other' }),
  );
  env = makeEnv();
  app = makeApp(env);
});

const movieBody = (extra = {}) => ({
  code: 'm001',
  title: 'The Film',
  durationMinutes: 150,
  censorRatingId: 1,
  releaseDate: '2026-12-25',
  filmType: 'REGIONAL',
  ...extra,
});
async function movie(p = ADMIN_A, extra = {}) {
  const res = await as(p, request(app).post(BASE)).send(movieBody(extra));
  expect(res.status).toBe(201);
  return res.body;
}
async function person(name, p = ADMIN_A) {
  const res = await as(p, request(app).post('/api/admin/masters/people')).send({
    code: name.slice(0, 5),
    name,
  });
  expect(res.status).toBe(201);
  return res.body;
}
async function distributor(name, p = ADMIN_A) {
  const res = await as(p, request(app).post('/api/admin/masters/distributors')).send({
    code: name.slice(0, 5),
    name,
  });
  expect(res.status).toBe(201);
  return res.body;
}
const tab = (p, id, path) => as(p, request(app).get(`${BASE}/${id}/${path}`));
const put = (p, id, path, body) => as(p, request(app).put(`${BASE}/${id}/${path}`)).send(body);

describe('movie master', () => {
  test('create: code upper-cased, interval default 15; trailerUrl read-only; inactive censor rating → 400', async () => {
    const m = await movie(ADMIN_A, { trailerUrl: 'https://evil.test/x' });
    expect(m).toMatchObject({
      code: 'M001',
      intervalMinutes: 15,
      trailerUrl: null,
      releaseDate: '2026-12-25',
    });
    const bad = await as(ADMIN_A, request(app).post(BASE)).send(movieBody({ code: 'm2', censorRatingId: 2 }));
    expect(bad.status).toBe(400);
    for (const b of [
      movieBody({ durationMinutes: 0 }),
      movieBody({ filmType: 'BOLLYWOOD' }),
      movieBody({ releaseDate: '25-12-2026' }),
      movieBody({ title: '' }),
    ])
      expect((await as(ADMIN_A, request(app).post(BASE)).send(b)).status).toBe(400);
  });

  test('tenant B → 404; no Movies permission → 403; list paginated with allow-listed sort', async () => {
    const m = await movie();
    expect((await as(ADMIN_B, request(app).get(`${BASE}/${m.id}`))).status).toBe(404);
    expect((await as(READER, request(app).get(BASE))).status).toBe(403);
    expect((await as(READER, request(app).post(BASE)).send(movieBody({ code: 'x' }))).status).toBe(403);
    const list = await as(ADMIN_A, request(app).get(`${BASE}?sort=-releaseDate&q=film`));
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect((await as(ADMIN_A, request(app).get(`${BASE}?sort=synopsis`))).status).toBe(400);
    expect((await as(ADMIN_B, request(app).get(BASE))).body.items).toHaveLength(0);
  });

  test('list query count does not grow with page size', async () => {
    for (let i = 0; i < 30; i++) await movie(ADMIN_A, { code: `m${i}` });
    const count = async (size) => {
      db.__calls.n = 0;
      const res = await as(ADMIN_A, request(app).get(`${BASE}?pageSize=${size}`));
      expect(res.status).toBe(200);
      return db.__calls.n;
    };
    expect(await count(1)).toBe(await count(100));
  });

  test('L5: reactivating a movie whose distributor, territory or person was deactivated meanwhile → 409 REF_INACTIVE', async () => {
    const d = await distributor('Reel Co');
    const pp = await person('Lead Actor');
    const m = await movie();
    const t1 = await put(ADMIN_A, m.id, 'distributors', {
      rowVersion: m.rowVersion,
      items: [
        {
          distributorId: d.id,
          filmTerritoryId: 1,
          fromDate: '2026-12-25',
          shares: [{ weekNo: 1, shareBp: 5000 }],
        },
      ],
    });
    expect(t1.status).toBe(200);
    const t2 = await put(ADMIN_A, m.id, 'credits', {
      rowVersion: t1.body.rowVersion,
      items: [{ personId: pp.id, creditType: 'ACTOR' }],
    });
    expect(t2.status).toBe(200);
    const cur = async () => (await as(ADMIN_A, request(app).get(`${BASE}/${m.id}`))).body;
    const off = await as(ADMIN_A, request(app).post(`${BASE}/${m.id}/deactivate`)).send({
      rowVersion: (await cur()).rowVersion,
    });
    expect(off.status).toBe(200);
    const setActive = (path, row, on) =>
      as(
        ADMIN_A,
        request(app).post(`/api/admin/masters/${path}/${row.id}/${on ? 'activate' : 'deactivate'}`),
      );
    const dNow = (await as(ADMIN_A, request(app).get(`/api/admin/masters/distributors/${d.id}`))).body;
    expect((await setActive('distributors', d, false).send({ rowVersion: dNow.rowVersion })).status).toBe(
      200,
    );
    const blocked = await as(ADMIN_A, request(app).post(`${BASE}/${m.id}/activate`)).send({
      rowVersion: (await cur()).rowVersion,
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details).toMatchObject({ reason: 'REF_INACTIVE', field: 'distributors' });
    expect((await cur()).isActive).toBe(false); // rolled back
    const dOff = (await as(ADMIN_A, request(app).get(`/api/admin/masters/distributors/${d.id}`))).body;
    expect((await setActive('distributors', d, true).send({ rowVersion: dOff.rowVersion })).status).toBe(200);
    const pNow = (await as(ADMIN_A, request(app).get(`/api/admin/masters/people/${pp.id}`))).body;
    expect((await setActive('people', pp, false).send({ rowVersion: pNow.rowVersion })).status).toBe(200);
    const blocked2 = await as(ADMIN_A, request(app).post(`${BASE}/${m.id}/activate`)).send({
      rowVersion: (await cur()).rowVersion,
    });
    expect(blocked2.body.error.details).toMatchObject({ reason: 'REF_INACTIVE', field: 'credits' });
    const pOff = (await as(ADMIN_A, request(app).get(`/api/admin/masters/people/${pp.id}`))).body;
    await setActive('people', pp, true).send({ rowVersion: pOff.rowVersion });
    const ok = await as(ADMIN_A, request(app).post(`${BASE}/${m.id}/activate`)).send({
      rowVersion: (await cur()).rowVersion,
    });
    expect(ok.status).toBe(200);
  });

  test('A4.19: reactivation reads its distributors, territories and people with HOLDLOCK before the movie CAS', async () => {
    // Same order as deactivating one of them (CAS on it, then read movies): no lock cycle, no 1205.
    const d = await distributor('Order Co');
    const pp = await person('Order Actor');
    const m = await movie();
    const t1 = await put(ADMIN_A, m.id, 'distributors', {
      rowVersion: m.rowVersion,
      items: [
        {
          distributorId: d.id,
          filmTerritoryId: 1,
          fromDate: '2026-12-25',
          shares: [{ weekNo: 1, shareBp: 5000 }],
        },
      ],
    });
    const t2 = await put(ADMIN_A, m.id, 'credits', {
      rowVersion: t1.body.rowVersion,
      items: [{ personId: pp.id, creditType: 'ACTOR' }],
    });
    const off = await as(ADMIN_A, request(app).post(`${BASE}/${m.id}/deactivate`)).send({
      rowVersion: t2.body.rowVersion,
    });
    db.__log.length = 0;
    const on = await as(ADMIN_A, request(app).post(`${BASE}/${m.id}/activate`)).send({
      rowVersion: off.body.rowVersion,
    });
    expect(on.status).toBe(200);
    const ops = db.__log.map((l) => `${l.model}.${l.op}${l.hint ? `:${l.hint}` : ''}`);
    const cas = ops.indexOf('Movie.update');
    expect(cas).toBeGreaterThan(-1);
    for (const model of ['Distributor', 'Person']) {
      const read = ops.findIndex((o) => o.startsWith(`${model}.`) && o.endsWith(':HOLDLOCK'));
      expect({ model, readBeforeCas: read > -1 && read < cas }).toEqual({ model, readBeforeCas: true });
      // and nothing reads it again after the CAS
      expect(ops.slice(cas).some((o) => o.startsWith(`${model}.`))).toBe(false);
    }
  });

  test('deactivate → 409 IN_USE while a show of the film is neither cancelled nor over (D97)', async () => {
    const m = await movie();
    M.Show.rows.length = 0;
    M.Show.rows.push({
      Id: 1,
      TenantId: 10,
      MovieId: m.id,
      Status: 'DRAFT',
      EndsAtUtc: new Date(Date.now() + 6e4),
    });
    const off = () =>
      as(ADMIN_A, request(app).post(`${BASE}/${m.id}/deactivate`)).send({ rowVersion: m.rowVersion });
    const res = await off();
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ reason: 'IN_USE', usedBy: 'show' });
    M.Show.rows[0].Status = 'CANCELLED';
    expect((await off()).status).toBe(200);
  });
});

describe('movie timings and share weeks (A26, A3.9)', () => {
  test('interval and end credits must fit inside the film, on the movie and per cinema', async () => {
    for (const [extra, path] of [
      [{ durationMinutes: 5, intervalMinutes: 5 }, 'body.intervalMinutes'],
      [{ durationMinutes: 30, intervalMinutes: 0, endCreditMinutes: 45 }, 'body.endCreditMinutes'],
    ]) {
      const r = await as(ADMIN_A, request(app).post(BASE)).send(movieBody(extra));
      expect(r.status).toBe(400);
      expect(r.body.error.details.map((x) => x.path)).toContain(path);
    }
    const m = await movie(ADMIN_A, { durationMinutes: 40, intervalMinutes: 10 });
    const r = await put(ADMIN_A, m.id, 'cinema-intervals', {
      rowVersion: m.rowVersion,
      items: [{ cinemaId: 100, intervalMinutes: 40 }],
    });
    expect(r.status).toBe(400);
    expect(r.body.error.details.map((x) => x.path)).toContain('body.items.0.intervalMinutes');
    // shortening the film below a saved per-cinema interval is refused too
    const ok = await put(ADMIN_A, m.id, 'cinema-intervals', {
      rowVersion: m.rowVersion,
      items: [{ cinemaId: 100, intervalMinutes: 30 }],
    });
    expect(ok.status).toBe(200);
    const shorter = await as(ADMIN_A, request(app).put(`${BASE}/${m.id}`)).send({
      ...movieBody({ durationMinutes: 25, intervalMinutes: 10 }),
      rowVersion: ok.body.rowVersion,
    });
    expect(shorter.status).toBe(400);
    expect(shorter.body.error.details.map((x) => x.path)).toContain('body.durationMinutes');
  });

  test('shares: week 0 stands alone; otherwise weeks 1..n with no gap', async () => {
    const m = await movie();
    const d = await distributor('Dist');
    const send = (shares) =>
      put(ADMIN_A, m.id, 'distributors', {
        rowVersion: m.rowVersion,
        items: [{ distributorId: d.id, filmTerritoryId: 1, fromDate: '2026-12-25', toDate: null, shares }],
      });
    for (const weeks of [
      [0, 1],
      [2, 3],
      [1, 3],
    ]) {
      const r = await send(weeks.map((weekNo) => ({ weekNo, shareBp: 4000 })));
      expect({ weeks, status: r.status }).toEqual({ weeks, status: 400 });
      expect(r.body.error.details.map((x) => x.path)).toContain('body.items.0.shares');
    }
    expect(
      (
        await send([
          { weekNo: 2, shareBp: 4000 },
          { weekNo: 1, shareBp: 5000 },
        ])
      ).status,
    ).toBe(200);
  });
});

describe('distributors and people', () => {
  test('staff of one cinema change them with the right to films, and not without it (D124)', async () => {
    const own = { distributors: await distributor('Shared'), people: await person('Shared Star') };
    await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
      for (const [key, row] of Object.entries(own)) {
        const url = `/api/admin/masters/${key}`;
        const now = await as(ADMIN_A, request(app).get(`${url}/${row.id}`));
        expect(now.status).toBe(200);
        const { rowVersion } = now.body;
        const answers = [
          await as(ADMIN_A, request(app).post(url)).send({ code: 'new1', name: 'New' }),
          await as(ADMIN_A, request(app).put(`${url}/${row.id}`)).send({ code: 'x1', name: 'X', rowVersion }),
          await as(ADMIN_A, request(app).post(`${url}/${row.id}/deactivate`)).send({ rowVersion }),
        ];
        expect(answers.map((r) => r.status)).toEqual([201, 200, 409]);
      }
    });
    await withPrincipal(ADMIN_A, { cinemaIds: [100], permissions: { Movies: ['read'] } }, async () => {
      for (const [key, row] of Object.entries(own)) {
        const url = `/api/admin/masters/${key}`;
        const answers = [
          await as(ADMIN_A, request(app).post(url)).send({ code: 'new2', name: 'New' }),
          await as(ADMIN_A, request(app).put(`${url}/${row.id}`)).send({ code: 'x2', name: 'X' }),
        ];
        expect(answers.map((r) => r.status)).toEqual([403, 403]);
      }
    });
  });

  test('distributor: GSTIN checked; deactivation refused while an active movie uses it', async () => {
    const bad = await as(ADMIN_A, request(app).post('/api/admin/masters/distributors')).send({
      code: 'd1',
      name: 'D',
      gstin: '27AAAAA0000A1Z0',
    });
    expect(bad.status).toBe(400);
    const post = (body) =>
      as(ADMIN_A, request(app).post('/api/admin/masters/distributors')).send({
        code: 'd2',
        name: 'D2',
        gstin: '27AAPFU0939F1ZV',
        ...body,
      });
    const wrongState = await post({ stateId: 32 });
    expect(wrongState.status).toBe(400);
    expect(wrongState.body.error.details[0]).toMatchObject({ path: 'body.gstin', type: 'gstin.state' });
    expect((await post({ stateId: 27 })).status).toBe(201);
    const d = await distributor('Yash Raj');
    const m = await movie();
    const saved = await put(ADMIN_A, m.id, 'distributors', {
      rowVersion: m.rowVersion,
      items: [
        {
          distributorId: d.id,
          filmTerritoryId: 1,
          fromDate: '2026-12-25',
          shares: [{ weekNo: 1, shareBp: 5000 }],
        },
      ],
    });
    expect(saved.status).toBe(200);
    const deact = await as(
      ADMIN_A,
      request(app).post(`/api/admin/masters/distributors/${d.id}/deactivate`),
    ).send({
      rowVersion: d.rowVersion,
    });
    expect(deact.status).toBe(409);
    expect(deact.body.error.details).toMatchObject({ reason: 'IN_USE', usedBy: 'movie' });
  });

  test('person: photo must be this tenant’s person image; deactivation refused while credited on an active movie', async () => {
    for (const photoPath of [img('person', 20), img('brand'), '../etc/passwd'])
      expect(
        (
          await as(ADMIN_A, request(app).post('/api/admin/masters/people')).send({
            code: 'p1',
            name: 'P',
            photoPath,
          })
        ).status,
      ).toBe(404);
    const ok = await as(ADMIN_A, request(app).post('/api/admin/masters/people')).send({
      code: 'p1',
      name: 'P',
      photoPath: img('person'),
    });
    expect(ok.status).toBe(201);
    const m = await movie();
    await put(ADMIN_A, m.id, 'credits', {
      rowVersion: m.rowVersion,
      items: [{ personId: ok.body.id, creditType: 'DIRECTOR' }],
    });
    const deact = await as(
      ADMIN_A,
      request(app).post(`/api/admin/masters/people/${ok.body.id}/deactivate`),
    ).send({
      rowVersion: ok.body.rowVersion,
    });
    expect(deact.status).toBe(409);
    expect((await as(ADMIN_B, request(app).get(`/api/admin/masters/people/${ok.body.id}`))).status).toBe(404);
  });
});

describe('movie tabs', () => {
  const TABS = ['classification', 'credits', 'distributors', 'media', 'sales-channels', 'cinema-intervals'];
  const empty = {
    classification: { languageIds: [1], genreIds: [1], movieFormatIds: [1], soundFormatIds: [] },
    credits: { items: [] },
    distributors: { items: [] },
    media: { items: [] },
    'sales-channels': { items: [] },
    'cinema-intervals': { items: [] },
  };

  test('every tab: tenant B → 404, no permission → 403, bad id/body → 400, stale rowVersion → 409', async () => {
    const m = await movie();
    for (const t of TABS) {
      expect((await tab(ADMIN_A, m.id, t)).status).toBe(200);
      expect((await tab(ADMIN_B, m.id, t)).status).toBe(404);
      expect((await put(ADMIN_B, m.id, t, { rowVersion: m.rowVersion, ...empty[t] })).status).toBe(404);
      expect((await tab(READER, m.id, t)).status).toBe(403);
      expect((await put(READER, m.id, t, { rowVersion: m.rowVersion, ...empty[t] })).status).toBe(403);
      expect((await tab(ADMIN_A, 'abc', t)).status).toBe(400);
      expect((await put(ADMIN_A, m.id, t, { ...empty[t] })).status).toBe(400);
      const stale = await put(ADMIN_A, m.id, t, {
        rowVersion: Buffer.alloc(8).toString('base64'),
        ...empty[t],
      });
      expect(stale.status).toBe(409);
      expect((await put(ADMIN_A, 99999, t, { rowVersion: m.rowVersion, ...empty[t] })).status).toBe(404);
    }
  });

  test('classification: saved in order; rowVersion moves; inactive language only if already there', async () => {
    const m = await movie();
    const r = await put(ADMIN_A, m.id, 'classification', {
      rowVersion: m.rowVersion,
      languageIds: [2, 1],
      genreIds: [1],
      movieFormatIds: [1],
      soundFormatIds: [1],
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ languageIds: [2, 1], soundFormatIds: [1] });
    expect(r.body.rowVersion).not.toBe(m.rowVersion);
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'MOVIE_CLASSIFICATION_REPLACED' }),
    );
    const bad = await put(ADMIN_A, m.id, 'classification', {
      rowVersion: r.body.rowVersion,
      languageIds: [3],
      genreIds: [1],
      movieFormatIds: [1],
      soundFormatIds: [],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0].path).toBe('body.languageIds.0');
    for (const b of [{ languageIds: [] }, { languageIds: [1, 1] }, { genreIds: undefined }])
      expect(
        (
          await put(ADMIN_A, m.id, 'classification', {
            ...empty.classification,
            rowVersion: r.body.rowVersion,
            ...b,
          })
        ).status,
      ).toBe(400);
  });

  test('classification: what a show on sale uses stays on the film (D111)', async () => {
    M.MovieFormat.rows.push(seed({ Id: 2, Code: '3D' }));
    const m = await movie();
    const save = (rowVersion, lists) =>
      put(ADMIN_A, m.id, 'classification', { ...empty.classification, rowVersion, ...lists });
    const full = { languageIds: [1, 2], movieFormatIds: [1, 2], soundFormatIds: [1] };
    let { rowVersion } = (await save(m.rowVersion, full)).body;
    M.Show.rows.push({
      Id: 1,
      TenantId: 10,
      MovieId: m.id,
      LanguageId: 2,
      MovieFormatId: 1,
      SoundFormatId: 1,
      EndsAtUtc: new Date(Date.now() + 864e5),
    });
    // A refused save puts the rows back as copies, so look the show up each time.
    const change = (values) => Object.assign(M.Show.rows[0], values);
    for (const Status of ['OPEN', 'CLOSED']) {
      change({ Status });
      for (const lists of [{ languageIds: [1] }, { movieFormatIds: [2] }, { soundFormatIds: [] }]) {
        const res = await save(rowVersion, { ...full, ...lists });
        expect(res.status).toBe(409);
        expect(res.body.error.details).toEqual({ reason: 'IN_USE', usedBy: 'show' });
      }
    }
    // Another language may go, and the order may change.
    ({ rowVersion } = (await save(rowVersion, { ...full, languageIds: [2] })).body);
    expect(rowVersion).toBeTruthy();
    // A draft is checked again when it is opened; a show that is over no longer matters.
    change({ Status: 'DRAFT' });
    ({ rowVersion } = (await save(rowVersion, { ...full, languageIds: [1] })).body);
    expect(rowVersion).toBeTruthy();
    change({ Status: 'CLOSED', LanguageId: 1, EndsAtUtc: new Date(Date.now() - 1000) });
    expect((await save(rowVersion, { ...full, languageIds: [2] })).status).toBe(200);
  });

  test('credits: names joined; characterName only for actors; other tenant / inactive person → 400', async () => {
    const m = await movie();
    const a = await person('Actor One');
    const b = await person('Other', ADMIN_B);
    const r = await put(ADMIN_A, m.id, 'credits', {
      rowVersion: m.rowVersion,
      items: [
        { personId: a.id, creditType: 'ACTOR', characterName: 'Hero', sortOrder: 1 },
        { personId: a.id, creditType: 'PRODUCER' },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body.items[0]).toMatchObject({
      personName: 'Actor One',
      creditType: 'PRODUCER',
      characterName: null,
    });
    const cross = await put(ADMIN_A, m.id, 'credits', {
      rowVersion: r.body.rowVersion,
      items: [{ personId: b.id, creditType: 'ACTOR' }],
    });
    expect(cross.status).toBe(400);
    for (const items of [
      [{ personId: a.id, creditType: 'DIRECTOR', characterName: 'X' }],
      [{ personId: a.id, creditType: 'GAFFER' }],
      [
        { personId: a.id, creditType: 'ACTOR' },
        { personId: a.id, creditType: 'ACTOR' },
      ],
    ])
      expect((await put(ADMIN_A, m.id, 'credits', { rowVersion: r.body.rowVersion, items })).status).toBe(
        400,
      );
  });

  test('distributors: shares saved per period; overlapping periods of a territory → 400; other tenant territory → 400', async () => {
    const m = await movie();
    const d = await distributor('Dist');
    const period = (extra) => ({
      distributorId: d.id,
      filmTerritoryId: 1,
      fromDate: '2026-12-25',
      toDate: '2027-01-31',
      shares: [
        { weekNo: 1, shareBp: 5000 },
        { weekNo: 2, shareBp: 4250 },
      ],
      ...extra,
    });
    const r = await put(ADMIN_A, m.id, 'distributors', {
      rowVersion: m.rowVersion,
      items: [
        period(),
        period({ fromDate: '2027-02-01', toDate: null, shares: [{ weekNo: 0, shareBp: 3000 }] }),
        period({ filmTerritoryId: 2 }),
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(3);
    expect(r.body.items.find((x) => x.fromDate === '2027-02-01').shares).toEqual([
      { weekNo: 0, shareBp: 3000 },
    ]);
    expect(r.body.items[0]).toMatchObject({ distributorName: 'Dist', filmTerritoryName: 'Mumbai' });
    expect(M.MovieShareTerm.rows).toHaveLength(5);
    const overlap = await put(ADMIN_A, m.id, 'distributors', {
      rowVersion: r.body.rowVersion,
      items: [period({ toDate: null }), period({ fromDate: '2027-06-01', toDate: '2027-07-01' })],
    });
    expect(overlap.status).toBe(400);
    expect(overlap.body.error.details[0].type).toBe('period.overlap');
    const cross = await put(ADMIN_A, m.id, 'distributors', {
      rowVersion: r.body.rowVersion,
      items: [period({ filmTerritoryId: 3 })],
    });
    expect(cross.status).toBe(400);
    for (const items of [
      [period({ toDate: '2026-01-01' })],
      [period({ shares: [] })],
      [period({ shares: [{ weekNo: 1, shareBp: 10001 }] })],
      [
        period({
          shares: [
            { weekNo: 1, shareBp: 1 },
            { weekNo: 1, shareBp: 2 },
          ],
        }),
      ],
    ])
      expect(
        (await put(ADMIN_A, m.id, 'distributors', { rowVersion: r.body.rowVersion, items })).status,
      ).toBe(400);
    // Replacing with nothing removes the share terms too.
    const cleared = await put(ADMIN_A, m.id, 'distributors', { rowVersion: r.body.rowVersion, items: [] });
    expect(cleared.status).toBe(200);
    expect(M.MovieShareTerm.rows).toHaveLength(0);
  });

  test('A22, A3.6: a replaced poster loses all its variants after commit; a new one must be on disk', async () => {
    const fs = require('node:fs');
    const m = await movie();
    const base = (n) => `10/movie-poster/${'c'.repeat(30)}${n}`;
    const files = (n) => ['thumb', 'md', 'lg'].map((v) => `${base(n)}-${v}.webp`);
    const exists = (rel) => fs.existsSync(diskPath(env, rel));
    files('01').forEach((r) => plantUpload(env, r));
    files('02').forEach((r) => plantUpload(env, r));
    const poster = (n) => [{ mediaType: 'POSTER', filePath: `${base(n)}-md.webp` }];
    const first = await put(ADMIN_A, m.id, 'media', { rowVersion: m.rowVersion, items: poster('01') });
    expect(first.status).toBe(200);
    const missing = await put(ADMIN_A, m.id, 'media', {
      rowVersion: first.body.rowVersion,
      items: poster('03'),
    });
    expect(missing.status).toBe(400);
    expect(missing.body.error.details.map((d) => d.path)).toContain('body.items.0.filePath');
    const second = await put(ADMIN_A, m.id, 'media', {
      rowVersion: first.body.rowVersion,
      items: poster('02'),
    });
    expect(second.status).toBe(200);
    expect(files('01').map(exists)).toEqual([false, false, false]);
    expect(files('02').map(exists)).toEqual([true, true, true]);
  });

  test('D87: a poster another film also uses stays on disk when one film drops it', async () => {
    const fs = require('node:fs');
    const shared = `10/movie-poster/${'d'.repeat(32)}-md.webp`;
    plantUpload(env, shared);
    const items = [{ mediaType: 'POSTER', filePath: shared }];
    const a = await movie();
    const b = await movie(ADMIN_A, { code: 'SHARED2', title: 'Second' });
    const one = await put(ADMIN_A, a.id, 'media', { rowVersion: a.rowVersion, items });
    const two = await put(ADMIN_A, b.id, 'media', { rowVersion: b.rowVersion, items });
    expect([one.status, two.status]).toEqual([200, 200]);
    const onDisk = () => fs.existsSync(diskPath(env, shared));
    await put(ADMIN_A, a.id, 'media', { rowVersion: one.body.rowVersion, items: [] });
    expect(onDisk()).toBe(true);
    await put(ADMIN_A, b.id, 'media', { rowVersion: two.body.rowVersion, items: [] });
    expect(onDisk()).toBe(false);
  });

  test('D87: a tab is read with the movie version first, so a save in between can only make it stale', async () => {
    const m = await movie();
    for (const tab of ['classification', 'credits', 'distributors', 'sales-channels', 'cinema-intervals']) {
      db.__log.length = 0;
      expect((await as(ADMIN_A, request(app).get(`${BASE}/${m.id}/${tab}`))).status).toBe(200);
      expect(db.__log[0]).toMatchObject({ model: 'Movie', op: 'findOne' });
      expect(db.__log.filter((l) => l.model === 'Movie')).toHaveLength(1);
    }
  });

  test('media: own-tenant images of the right entity; one poster, one banner; https trailer', async () => {
    const m = await movie();
    const r = await put(ADMIN_A, m.id, 'media', {
      rowVersion: m.rowVersion,
      trailerUrl: 'https://www.youtube.com/watch?v=abc123',
      items: [
        { mediaType: 'POSTER', filePath: img('movie-poster', 10, 1) },
        { mediaType: 'BANNER', filePath: img('movie-poster', 10, 2) },
        { mediaType: 'STILL', filePath: img('movie-still', 10, 3), sortOrder: 1 },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body.trailerUrl).toBe('https://www.youtube.com/watch?v=abc123');
    expect(r.body.items).toHaveLength(3);
    expect((await as(ADMIN_A, request(app).get(`${BASE}/${m.id}`))).body.trailerUrl).toBe(
      'https://www.youtube.com/watch?v=abc123',
    );
    const rv = r.body.rowVersion;
    for (const filePath of [img('movie-poster', 20, 1), img('movie-still', 10, 1), 'x/../../etc'])
      expect(
        (await put(ADMIN_A, m.id, 'media', { rowVersion: rv, items: [{ mediaType: 'POSTER', filePath }] }))
          .status,
      ).toBe(404);
    const twoPosters = await put(ADMIN_A, m.id, 'media', {
      rowVersion: rv,
      items: [
        { mediaType: 'POSTER', filePath: img('movie-poster', 10, 4) },
        { mediaType: 'POSTER', filePath: img('movie-poster', 10, 5) },
      ],
    });
    expect(twoPosters.status).toBe(400);
    for (const trailerUrl of [
      'https://x@www.youtube.com/watch?v=abc123',
      'https://videos.example.com/t.mp4',
      'http://www.youtube.com/watch?v=abc123',
      'javascript:alert(1)',
      'ftp://x.test/a',
    ])
      expect((await put(ADMIN_A, m.id, 'media', { rowVersion: rv, trailerUrl, items: [] })).status).toBe(400);
    const stills = Array.from({ length: 21 }, (_, i) => ({
      mediaType: 'STILL',
      filePath: img('movie-still', 10, 10 + i),
    }));
    expect((await put(ADMIN_A, m.id, 'media', { rowVersion: rv, items: stills })).status).toBe(400);
  });

  test('sales channels: every active channel, allowed unless a row says otherwise; inactive or other tenant → 400', async () => {
    const m = await movie();
    const g = await tab(ADMIN_A, m.id, 'sales-channels');
    expect(g.body.items.map((c) => [c.salesChannelId, c.isAllowed])).toEqual([
      [2, true],
      [1, true],
    ]);
    const r = await put(ADMIN_A, m.id, 'sales-channels', {
      rowVersion: m.rowVersion,
      items: [{ salesChannelId: 1, isAllowed: false }],
    });
    expect(r.status).toBe(200);
    expect(r.body.items.find((c) => c.salesChannelId === 1).isAllowed).toBe(false);
    for (const id of [3, 4])
      expect(
        (
          await put(ADMIN_A, m.id, 'sales-channels', {
            rowVersion: r.body.rowVersion,
            items: [{ salesChannelId: id, isAllowed: false }],
          })
        ).status,
      ).toBe(400);
  });

  test('cinema intervals: other tenant cinema → 400; cinema-restricted staff touch only their cinemas', async () => {
    const m = await movie();
    const r = await put(ADMIN_A, m.id, 'cinema-intervals', {
      rowVersion: m.rowVersion,
      items: [
        { cinemaId: 100, intervalMinutes: 20 },
        { cinemaId: 200, intervalMinutes: 10 },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([
      { cinemaId: 100, cinemaName: 'Andheri', intervalMinutes: 20 },
      { cinemaId: 200, cinemaName: 'Pune', intervalMinutes: 10 },
    ]);
    expect(
      (
        await put(ADMIN_A, m.id, 'cinema-intervals', {
          rowVersion: r.body.rowVersion,
          items: [{ cinemaId: 300, intervalMinutes: 5 }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await put(ADMIN_A, m.id, 'cinema-intervals', {
          rowVersion: r.body.rowVersion,
          items: [{ cinemaId: 100, intervalMinutes: 61 }],
        })
      ).status,
    ).toBe(400);
    // The same admin restricted to cinema 100 (overridden by userId, undone after the block).
    await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
      const g = await tab(ADMIN_A, m.id, 'cinema-intervals');
      expect(g.body.items.map((x) => x.cinemaId)).toEqual([100]);
      const out = await put(ADMIN_A, m.id, 'cinema-intervals', {
        rowVersion: g.body.rowVersion,
        items: [{ cinemaId: 200, intervalMinutes: 5 }],
      });
      expect(out.status).toBe(400);
      const ok = await put(ADMIN_A, m.id, 'cinema-intervals', {
        rowVersion: g.body.rowVersion,
        items: [{ cinemaId: 100, intervalMinutes: 30 }],
      });
      expect(ok.status).toBe(200);
    });
    // Pune's override is untouched.
    expect(M.MovieCinemaSetting.rows.map((x) => [x.CinemaId, x.IntervalMinutes]).sort()).toEqual([
      [100, 30],
      [200, 10],
    ]);
  });
});

describe('films and staff of some cinemas (D124)', () => {
  const restricted = (fn) => withPrincipal(ADMIN_A, { cinemaIds: [100] }, fn);

  test('with the right to films they create, edit and deactivate them; without it nothing changes', async () => {
    const m = await movie();
    const reading = { cinemaIds: [100], permissions: { Movies: ['read'] } };
    await withPrincipal(ADMIN_A, reading, async () => {
      const post = (path, body = {}) => as(ADMIN_A, request(app).post(`${BASE}${path}`)).send(body);
      const { rowVersion } = m;
      const tries = [
        await post('', movieBody({ code: 'M002' })),
        await as(ADMIN_A, request(app).put(`${BASE}/${m.id}`)).send({
          ...movieBody({ durationMinutes: 90 }),
          rowVersion,
        }),
        await post(`/${m.id}/deactivate`, { rowVersion }),
        await put(ADMIN_A, m.id, 'classification', {
          rowVersion,
          languageIds: [1],
          genreIds: [1],
          movieFormatIds: [1],
          soundFormatIds: [],
        }),
        await put(ADMIN_A, m.id, 'credits', { rowVersion, items: [] }),
        await put(ADMIN_A, m.id, 'distributors', { rowVersion, items: [] }),
        await put(ADMIN_A, m.id, 'media', { rowVersion, trailerUrl: null, items: [] }),
        await put(ADMIN_A, m.id, 'sales-channels', { rowVersion, items: [] }),
        await put(ADMIN_A, m.id, 'certificate', { rowVersion, certificate: null }),
      ];
      expect(tries.map((r) => r.status)).toEqual(tries.map(() => 403));
      expect((await as(ADMIN_A, request(app).get(`${BASE}/${m.id}`))).status).toBe(200);
    });
    expect(M.Movie.rows).toHaveLength(1);
    expect(M.Movie.rows[0].DurationMinutes).toBe(m.durationMinutes);
    expect(M.Movie.rows[0].IsActive).toBe(true);
    await restricted(async () => {
      const made = await as(ADMIN_A, request(app).post(BASE)).send(movieBody({ code: 'M002' }));
      expect(made.status).toBe(201);
      const url = `${BASE}/${m.id}`;
      const edited = await as(ADMIN_A, request(app).put(url)).send({
        ...movieBody({ durationMinutes: 90 }),
        rowVersion: m.rowVersion,
      });
      expect([edited.status, edited.body.durationMinutes]).toEqual([200, 90]);
      const { rowVersion } = edited.body;
      const credits = await put(ADMIN_A, m.id, 'credits', { rowVersion, items: [] });
      expect(credits.status).toBe(200);
      const certificate = await put(ADMIN_A, m.id, 'certificate', {
        rowVersion: credits.body.rowVersion,
        certificate: null,
      });
      expect(certificate.status).toBe(200);
      const off = await as(ADMIN_A, request(app).post(`${url}/deactivate`)).send({
        rowVersion: certificate.body.rowVersion,
      });
      expect(off.status).toBe(200);
    });
  });

  test("another tenant's film stays a 404 for them", async () => {
    const theirs = await movie(ADMIN_B);
    await restricted(async () => {
      const r = await put(ADMIN_A, theirs.id, 'credits', { rowVersion: theirs.rowVersion, items: [] });
      expect(r.status).toBe(404);
    });
  });

  test("N9: a distributor's contact is shortened for staff who only read films", async () => {
    const made = await as(ADMIN_A, request(app).post('/api/admin/masters/distributors')).send({
      code: 'D9',
      name: 'Dist Nine',
      contactEmail: 'ravi@example.com',
      contactPhone: '9876543210',
    });
    expect(made.status).toBe(201);
    const url = `/api/admin/masters/distributors/${made.body.id}`;
    await withPrincipal(BOX_A, { permissions: { Movies: ['read'] } }, async () => {
      const { body } = await as(BOX_A, request(app).get(url));
      expect(body).toMatchObject({ contactEmail: 'r•••@example.com', contactPhone: '••••••3210' });
    });
    expect((await as(ADMIN_A, request(app).get(url))).body.contactEmail).toBe('ravi@example.com');
  });

  test('distributor shares are read with Movies:edit only; the other tabs with Movies:read', async () => {
    const m = await movie();
    await withPrincipal(BOX_A, { permissions: { Movies: ['read'] } }, async () => {
      expect((await tab(BOX_A, m.id, 'distributors')).status).toBe(403);
      expect((await tab(BOX_A, m.id, 'credits')).status).toBe(200);
    });
    expect((await tab(ADMIN_A, m.id, 'distributors')).status).toBe(200);
  });
});

describe('censor certificate (G9)', () => {
  const rel = (tenant, hex = 'c') => `${tenant}/movie-certificate/${hex.repeat(32)}.pdf`;
  const cert = (filePath, extra = {}) => ({
    certificateNumber: 'DIL/1/2026',
    issuedOn: '2026-12-01',
    filePath,
    fileName: 'U certificate.pdf',
    ...extra,
  });
  const fileExists = (r) => require('fs').existsSync(diskPath(env, r));

  test('attach, download (Movies:edit, no-store), replace drops the old file, null removes it; audited', async () => {
    const mv = await movie();
    const url = `${BASE}/${mv.id}/certificate`;
    expect((await as(ADMIN_A, request(app).get(url))).body).toEqual({
      certificate: null,
      rowVersion: mv.rowVersion,
    });
    plantUpload(env, rel(10), '%PDF-1.4 cert');
    const put = await as(ADMIN_A, request(app).put(url)).send({
      rowVersion: mv.rowVersion,
      certificate: cert(rel(10)),
    });
    expect(put.status).toBe(200);
    expect(put.body.certificate).toEqual(cert(rel(10)));
    expect((await as(ADMIN_A, request(app).get(url))).body).toEqual(put.body);
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'MOVIE_CERTIFICATE_REPLACED', before: null }),
    );

    const dl = await as(ADMIN_A, request(app).get(`${url}/download`).buffer(true));
    expect(dl.status).toBe(200);
    expect(dl.headers['content-type']).toBe('application/pdf');
    expect(dl.headers['cache-control']).toBe('private, no-store');
    expect(dl.headers['content-disposition']).toMatch(/^attachment; filename="U certificate.pdf"/);
    expect(audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'DOCUMENT_DOWNLOADED',
        entity: 'MovieCertificate',
        entityId: mv.id,
      }),
    );
    // N8: someone who only reads films sees the certificate's details, not where the file is
    await withPrincipal(BOX_A, { permissions: { Movies: ['read'] } }, async () => {
      const seen = await as(BOX_A, request(app).get(url));
      expect(seen.body.certificate).toEqual({ ...cert(rel(10)), filePath: null });
    });
    expect((await as(BOX_A, request(app).get(`${url}/download`))).status).toBe(403);
    expect((await as(ADMIN_B, request(app).get(`${url}/download`))).status).toBe(404);
    expect((await as(ADMIN_B, request(app).get(url))).status).toBe(404);

    plantUpload(env, rel(10, 'd'), '%PDF-1.4 new');
    const swap = await as(ADMIN_A, request(app).put(url)).send({
      rowVersion: put.body.rowVersion,
      certificate: cert(rel(10, 'd'), { issuedOn: null }),
    });
    expect(swap.status).toBe(200);
    expect(swap.body.certificate.issuedOn).toBeNull();
    expect(fileExists(rel(10))).toBe(false);
    expect(fileExists(rel(10, 'd'))).toBe(true);

    const stale = await as(ADMIN_A, request(app).put(url)).send({
      rowVersion: put.body.rowVersion,
      certificate: null,
    });
    expect(stale.body.error.code).toBe('STALE_WRITE');
    const gone = await as(ADMIN_A, request(app).put(url)).send({
      rowVersion: swap.body.rowVersion,
      certificate: null,
    });
    expect(gone.body.certificate).toBeNull();
    expect(M.MovieCertificate.rows).toHaveLength(0);
    expect(fileExists(rel(10, 'd'))).toBe(false);
    expect((await as(ADMIN_A, request(app).get(`${url}/download`))).status).toBe(404);
  });

  test("another tenant's path → 404; a file not uploaded, an image entity, blank number → 400", async () => {
    const mv = await movie();
    const url = `${BASE}/${mv.id}/certificate`;
    plantUpload(env, rel(20), '%PDF-1.4 b');
    expect(
      (
        await as(ADMIN_A, request(app).put(url)).send({
          rowVersion: mv.rowVersion,
          certificate: cert(rel(20)),
        })
      ).status,
    ).toBe(404);
    const missing = await as(ADMIN_A, request(app).put(url)).send({
      rowVersion: mv.rowVersion,
      certificate: cert(rel(10, 'e')),
    });
    expect(missing.status).toBe(400);
    expect(missing.body.error.details[0].path).toBe('body.certificate.filePath');
    const image = `10/movie-poster/${'a'.repeat(32)}-md.webp`;
    expect(
      (await as(ADMIN_A, request(app).put(url)).send({ rowVersion: mv.rowVersion, certificate: cert(image) }))
        .status,
    ).toBe(404);
    const blank = await as(ADMIN_A, request(app).put(url)).send({
      rowVersion: mv.rowVersion,
      certificate: cert(rel(10), { certificateNumber: '  ' }),
    });
    expect(blank.body.error.details[0].path).toBe('body.certificate.certificateNumber');
    expect(
      (await as(BOX_A, request(app).put(url)).send({ rowVersion: mv.rowVersion, certificate: null })).status,
    ).toBe(403);
  });

  test('issue date in the future → 400', async () => {
    const mv = await movie();
    plantUpload(env, rel(10, '1'), '%PDF-1.4 x');
    const res = await as(ADMIN_A, request(app).put(`${BASE}/${mv.id}/certificate`)).send({
      rowVersion: mv.rowVersion,
      certificate: cert(rel(10, '1'), { issuedOn: '2999-01-01' }),
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toBe('body.certificate.issuedOn');
  });

  test('a PDF deleted between the pre-check and the insert → 400, nothing saved', async () => {
    const mv = await movie();
    plantUpload(env, rel(10, '2'), '%PDF-1.4 x');
    const fsp = require('fs').promises;
    const real = fsp.access.bind(fsp);
    let calls = 0;
    const access = jest.spyOn(fsp, 'access').mockImplementation(async (...args) => {
      calls += 1;
      if (calls > 1) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return real(...args);
    });
    try {
      const res = await as(ADMIN_A, request(app).put(`${BASE}/${mv.id}/certificate`)).send({
        rowVersion: mv.rowVersion,
        certificate: cert(rel(10, '2')),
      });
      expect(res.status).toBe(400);
      expect(res.body.error.details[0]).toMatchObject({
        path: 'body.certificate.filePath',
        message: 'is not an uploaded file',
      });
    } finally {
      access.mockRestore();
    }
    expect(M.MovieCertificate.rows).toHaveLength(0);
  });

  test('the cleanup after a replace reads the references with HOLDLOCK (no snapshot read)', async () => {
    const mv = await movie();
    plantUpload(env, rel(10, '3'), '%PDF-1.4 a');
    plantUpload(env, rel(10, '4'), '%PDF-1.4 b');
    const first = await as(ADMIN_A, request(app).put(`${BASE}/${mv.id}/certificate`)).send({
      rowVersion: mv.rowVersion,
      certificate: cert(rel(10, '3')),
    });
    db.__log.length = 0;
    const second = await as(ADMIN_A, request(app).put(`${BASE}/${mv.id}/certificate`)).send({
      rowVersion: first.body.rowVersion,
      certificate: cert(rel(10, '4')),
    });
    expect(second.status).toBe(200);
    const cleanup = db.__log.filter((l) => l.model === 'MovieCertificate' && l.op === 'findAll');
    expect(cleanup.map((l) => l.hint)).toEqual(['HOLDLOCK']);
    expect(fileExists(rel(10, '3'))).toBe(false);
  });

  test('one PDF cannot be the certificate of two movies', async () => {
    const one = await movie();
    const two = await movie(ADMIN_A, { code: 'm002' });
    plantUpload(env, rel(10, 'f'), '%PDF-1.4 shared');
    const first = await as(ADMIN_A, request(app).put(`${BASE}/${one.id}/certificate`)).send({
      rowVersion: one.rowVersion,
      certificate: cert(rel(10, 'f')),
    });
    expect(first.status).toBe(200);
    const second = await as(ADMIN_A, request(app).put(`${BASE}/${two.id}/certificate`)).send({
      rowVersion: two.rowVersion,
      certificate: cert(rel(10, 'f')),
    });
    expect(second.status).toBe(400);
    expect(second.body.error.details[0]).toMatchObject({
      path: 'body.certificate.filePath',
      message: 'is attached to another movie',
    });
  });
});

describe('rebates (D76, D86)', () => {
  const rebate = (extra = {}) => ({
    stateId: 1,
    benefitType: 'TAX_REBATE',
    rebateBp: 5000,
    fromDate: '2027-01-01',
    toDate: '2027-01-31',
    ...extra,
  });
  const correctRebates = jest.fn(async () => 4);
  const connected = () =>
    makeApp(env, {}, { procedures: { hasTax: false, hasRebate: true, correctRebates } });
  const save = (mv, body, { on = app, p = ADMIN_A } = {}) =>
    as(p, request(on).put(`${BASE}/${mv.id}/rebates`)).send({
      rowVersion: mv.rowVersion,
      items: [rebate()],
      correctPastBookings: false,
      ...body,
    });
  beforeEach(() => {
    correctRebates.mockClear();
    M.State.rows.push(seed({ Id: 1, Name: 'Kerala' }), seed({ Id: 2, Name: 'Goa', IsActive: false }));
  });

  test('No: saved and read back with state names, procedure not called; audited; empty list clears', async () => {
    const mv = await movie();
    const put = await save(mv, {
      items: [
        rebate(),
        rebate({ benefitType: 'TAX_FREE', rebateBp: null, fromDate: '2027-02-01', toDate: null }),
      ],
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ correctionAvailable: false, correctedBookings: null });
    expect(put.body.items.map((i) => [i.stateName, i.benefitType, i.rebateBp])).toEqual([
      ['Kerala', 'TAX_REBATE', 5000],
      ['Kerala', 'TAX_FREE', null],
    ]);
    expect((await as(ADMIN_A, request(app).get(`${BASE}/${mv.id}/rebates`))).body).toEqual(put.body);
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'MOVIE_REBATES_REPLACED' }),
    );
    const cleared = await save({ ...mv, rowVersion: put.body.rowVersion }, { items: [] });
    expect(cleared.body.items).toEqual([]);
  });

  test('Yes without a connected procedure → 422 and nothing saved', async () => {
    const mv = await movie();
    const res = await save(mv, { correctPastBookings: true });
    expect(res.status).toBe(422);
    expect(res.body.error.details.reason).toBe('REBATE_NOT_CONFIGURED');
    expect(M.MovieRebate.rows).toHaveLength(0);
    expect((await save(mv, {})).status).toBe(200); // the rowVersion did not move
  });

  test('Yes with it → corrected with the save; a failing procedure saves nothing', async () => {
    const on = connected();
    const mv = await movie();
    const ok = await save(mv, { correctPastBookings: true }, { on });
    expect(ok.body).toMatchObject({ correctionAvailable: true, correctedBookings: 4 });
    expect(correctRebates).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 10 }), mv.id);
    correctRebates.mockRejectedValueOnce(new Error('refused'));
    const bad = await save(
      { ...mv, rowVersion: ok.body.rowVersion },
      { items: [], correctPastBookings: true },
      { on },
    );
    expect(bad.status).toBe(500);
    expect(M.MovieRebate.rows).toHaveLength(1);
  });

  test('F10: cinema-restricted staff can read rebates but not save them (they apply state-wide), nor correct (403)', async () => {
    const on = connected();
    const mv = await movie();
    await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
      const yes = await save(mv, { correctPastBookings: true }, { on });
      expect([yes.status, yes.body.error.message]).toEqual([
        403,
        'Film rebates apply to every cinema of the state; only a tenant-wide user can change them.',
      ]);
      expect(correctRebates).not.toHaveBeenCalled();
      expect((await save(mv, {}, { on })).status).toBe(403);
      expect(M.MovieRebate.rows).toHaveLength(0);
      const read = await as(ADMIN_A, request(on).get(`${BASE}/${mv.id}/rebates`));
      expect(read.status).toBe(200);
      expect(read.body.correctionAvailable).toBe(false); // so the admin shows the tab read-only
    });
    // Another tenant's film is still 404 for restricted staff, not 403.
    await withPrincipal(ADMIN_A, { cinemaIds: [100] }, async () => {
      expect((await save({ id: 999999, rowVersion: mv.rowVersion }, {}, { on })).status).toBe(404);
    });
  });

  test('400 / 403 / 404 / 409', async () => {
    const mv = await movie();
    const firstPath = async (items) => (await save(mv, { items })).body.error.details[0].path;
    expect(await firstPath([rebate({ rebateBp: null })])).toBe('body.items.0.rebateBp');
    expect(await firstPath([rebate({ rebateBp: 10001 })])).toBe('body.items.0.rebateBp');
    expect(await firstPath([rebate({ benefitType: 'TAX_FREE' })])).toBe('body.items.0.rebateBp');
    expect(await firstPath([rebate({ toDate: '2026-12-01' })])).toBe('body.items.0');
    expect(await firstPath([rebate({ stateId: 2 })])).toBe('body.items.0.stateId'); // inactive
    expect(await firstPath([rebate(), rebate({ fromDate: '2027-01-31' })])).toBe('body.items.1.fromDate');
    // the question must be answered
    expect((await save(mv, { correctPastBookings: undefined })).status).toBe(400);
    expect((await save(mv, { correctPastBookings: 'true' })).status).toBe(400);
    expect((await save(mv, {}, { p: BOX_A })).status).toBe(403);
    expect((await save(mv, {}, { p: ADMIN_B })).status).toBe(404);
    expect((await save(mv, {})).status).toBe(200);
    expect((await save(mv, {})).body.error.code).toBe('STALE_WRITE');
  });
});
