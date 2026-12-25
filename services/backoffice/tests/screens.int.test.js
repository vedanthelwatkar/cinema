'use strict';
// Screens and seat layouts against real SQL Server (RLS on): a 1,000-seat draft goes in with one
// OPENJSON statement (no 2,100-parameter failure) in the same number of queries as 10 seats; the
// filtered unique indexes keep one draft and one current version; the seat map is one query;
// seat blocks write history; another tenant sees nothing.
const request = require('supertest');
const { closeDb, getSequelize, withSystemContext, withTransaction } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { setup, sql, showableFilm } = require('./intSetup');
const { takeSeats } = require('../../../scripts/integration/fixtures');
const { BLOCK_SEATS_SQL, LOCK_BLOCKED_SEATS_SQL } = require('../src/services/seatBlocks.service');

let app;
let A;
let B;
let geo;
let screen;
let categoryId;
const as = (auth, req) => req.set('Authorization', auth);
const ROWS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const seats = (n) =>
  Array.from({ length: n }, (_, i) => {
    const y = Math.floor(i / 40);
    const row = y < 26 ? ROWS[y] : `A${ROWS[y - 26]}`;
    return {
      row,
      number: (i % 40) + 1,
      label: `${row}${(i % 40) + 1}`,
      x: i % 40,
      y,
      seatCategoryId: categoryId,
      type: 'NORMAL',
      coupleGroup: null,
    };
  });

beforeAll(async () => {
  ({
    app,
    tenants: [A, B],
  } = await setup(2));
  [geo] = await sql(
    `SELECT TOP 1 c.CityId, c.StateId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId
       FROM Master.City c WHERE c.IsActive = 1 ORDER BY c.CityId`,
  );
  const co = await as(A.auth, request(app).post('/api/admin/masters/companies')).send({
    name: 'Screen Co',
    shortName: 'Scr',
    companyType: 'PRIVATE_LIMITED',
    pan: 'SCRNP1234S',
  });
  const cinema = await as(A.auth, request(app).post('/api/admin/cinemas')).send({
    companyId: co.body.id,
    code: 'SCRC',
    name: 'Screen Cinema',
    stateId: geo.StateId,
    cityId: geo.CityId,
    addressLine1: 'Main Road',
    timeZoneId: geo.TimeZoneId,
  });
  const cat = await as(A.auth, request(app).post('/api/admin/masters/seat-categories')).send({
    name: 'Gold',
    code: 'GOLD',
    colorHex: '#FFAA00',
  });
  categoryId = cat.body.id;
  const res = await as(A.auth, request(app).post('/api/admin/screens')).send({
    cinemaId: cinema.body.id,
    code: 'S1',
    name: 'Screen 1',
    screenType: 'IMAX',
  });
  expect(res.status).toBe(201);
  screen = res.body;
});
afterAll(() => closeDb());

const draft = (body) =>
  as(A.auth, request(app).put(`/api/admin/screens/${screen.id}/layouts/draft`)).send(body);

test('1,000 seats in one OPENJSON insert, same query count as 10; publish; one current; seat map in one query', async () => {
  const counter = startQueryCounter(getSequelize());
  const small = await draft({ rowVersion: null, grid: { rows: 25, cols: 40 }, seats: seats(10) });
  expect(small.status).toBe(200);
  const smallCount = counter.count;
  await as(
    A.auth,
    request(app)
      .delete(`/api/admin/screens/${screen.id}/layouts/draft`)
      .query({ rowVersion: small.body.rowVersion }),
  );
  counter.reset();
  const big = await draft({ rowVersion: null, grid: { rows: 25, cols: 40 }, seats: seats(1000) });
  expect(big.status).toBe(200);
  expect(counter.count).toBe(smallCount);
  expect(big.body.seats).toHaveLength(1000);
  counter.reset();
  const got = await as(A.auth, request(app).get(`/api/admin/screens/${screen.id}/layouts/${big.body.id}`));
  expect(got.body.seats).toHaveLength(1000);
  // authenticate's principal load + the RLS session setup are outside the seat-map query itself
  expect(counter.queries.filter((q) => /FROM dbo\.ScreenLayout l/.test(q))).toHaveLength(1);
  counter.stop();

  const pub = await as(
    A.auth,
    request(app).post(`/api/admin/screens/${screen.id}/layouts/draft/publish`),
  ).send({
    rowVersion: big.body.rowVersion,
  });
  expect(pub.body).toMatchObject({ status: 'PUBLISHED', isCurrent: true });
  const v2 = await draft({ rowVersion: null, grid: { rows: 1, cols: 40 }, seats: seats(40) });
  await as(A.auth, request(app).post(`/api/admin/screens/${screen.id}/layouts/draft/publish`)).send({
    rowVersion: v2.body.rowVersion,
  });
  const [{ n }] = await withSystemContext('test:count-current', () =>
    sql('SELECT COUNT(*) AS n FROM dbo.ScreenLayout WHERE ScreenId = :s AND IsCurrent = 1', { s: screen.id }),
  );
  expect(n).toBe(1);
  const s = await as(A.auth, request(app).get(`/api/admin/screens/${screen.id}`));
  expect(s.body.capacity).toBe(40);
});

test('blocks write history; tenant B sees neither layouts nor blocks', async () => {
  const versions = await as(A.auth, request(app).get(`/api/admin/screens/${screen.id}/layouts`));
  const current = versions.body.items.find((l) => l.isCurrent);
  const layout = await as(A.auth, request(app).get(`/api/admin/screens/${screen.id}/layouts/${current.id}`));
  const seatIds = layout.body.seats.slice(0, 3).map((x) => x.id);
  const res = await as(A.auth, request(app).post(`/api/admin/screens/${screen.id}/seat-blocks`)).send({
    seatIds,
    reason: 'BROKEN',
    fromUtc: new Date(Date.now() - 36e5).toISOString(),
    toUtc: null,
  });
  expect(res.status).toBe(201);
  expect(res.body.items).toHaveLength(3);
  const hist = await as(
    A.auth,
    request(app).get(`/api/admin/screens/${screen.id}/seats/${seatIds[0]}/history`),
  );
  expect(hist.body.items[0]).toMatchObject({
    oldStatus: 'AVAILABLE',
    newStatus: 'BLOCKED',
    reason: 'BROKEN',
  });
  expect(
    (await as(B.auth, request(app).get(`/api/admin/screens/${screen.id}/layouts/${current.id}`))).status,
  ).toBe(404);
  expect((await as(B.auth, request(app).get(`/api/admin/screens/${screen.id}/seat-blocks`))).status).toBe(
    404,
  );
  // The raw-SQL paths (keyset history, OPENJSON seat lookups) are tenant-scoped too.
  expect(
    (await as(B.auth, request(app).get(`/api/admin/screens/${screen.id}/seats/${seatIds[0]}/history`)))
      .status,
  ).toBe(404);
  const foreign = await as(B.auth, request(app).post(`/api/admin/screens/${screen.id}/seat-blocks`)).send({
    seatIds,
    reason: 'BROKEN',
    fromUtc: new Date(Date.now() + 864e5).toISOString(),
    toUtc: null,
  });
  expect(foreign.status).toBe(404);
  // Keyset paging over the real index: one row per page, newest first, then the end.
  const H = `/api/admin/screens/${screen.id}/seats/${seatIds[0]}/history`;
  const p1 = await as(A.auth, request(app).get(H).query({ pageSize: 1 }));
  expect(p1.body.items).toHaveLength(1);
  expect(p1.body.nextCursor).toBeNull(); // one history row for this seat
});

test('F1: block times are stored in UTC whatever the process time zone', async () => {
  const S = `/api/admin/screens/${screen.id}`;
  const versions = await as(A.auth, request(app).get(`${S}/layouts`));
  const current = versions.body.items.find((l) => l.isCurrent);
  const layout = await as(A.auth, request(app).get(`${S}/layouts/${current.id}`));
  const seatIds = layout.body.seats.slice(10, 12).map((x) => x.id);
  const day = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const fromUtc = `${day}T10:00:00.000Z`;
  const toUtc = `${day}T18:30:00.000Z`;
  // Before the fix Sequelize wrote these in the process's zone with an offset ('… 15:30:00.000
  // +05:30' in IST) and DATETIME2 kept the local time. CI runs this file again under
  // Asia/Kolkata (npm run test:integration:tz): a UTC runner alone would not notice.
  const res = await as(A.auth, request(app).post(`${S}/seat-blocks`)).send({
    seatIds,
    reason: 'BROKEN',
    fromUtc,
    toUtc,
  });
  expect(res.status).toBe(201);
  const stored = await withSystemContext('test:read-block-times', () =>
    sql(
      `SELECT CONVERT(varchar(23), FromUtc, 126) AS FromUtc, CONVERT(varchar(23), ToUtc, 126) AS ToUtc
         FROM dbo.SeatBlock WHERE TenantId = :tenantId AND Id IN (:ids)`,
      { tenantId: A.id, ids: res.body.items.map((b) => b.id) },
    ),
  );
  expect(stored).toHaveLength(2);
  for (const row of stored) expect(row).toEqual({ FromUtc: `${day}T10:00:00`, ToUtc: `${day}T18:30:00` });
  // And the API reads them back as they were sent.
  const list = (await as(A.auth, request(app).get(`${S}/seat-blocks?active=true`))).body.items.filter((b) =>
    res.body.items.some((c) => c.id === b.id),
  );
  expect(list.map((b) => [b.fromUtc, b.toUtc])).toEqual([
    [fromUtc, toUtc],
    [fromUtc, toUtc],
  ]);
  const done = await as(A.auth, request(app).post(`${S}/seat-blocks/release`)).send({
    blockIds: res.body.items.map((b) => b.id),
  });
  expect(done.body).toEqual({ released: 2 });
});

test('D87: a scheduled version and today’s: block both, release many, take the scheduled one back', async () => {
  const S = `/api/admin/screens/${screen.id}`;
  const date = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const at = (n) => new Date(Date.now() + n * 864e5).toISOString();
  const post = (path, body) => as(A.auth, request(app).post(`${S}${path}`)).send(body);
  const items = (await as(A.auth, request(app).get(`${S}/seat-blocks?active=true`))).body.items;
  const all = await post('/seat-blocks/release', { blockIds: items.map((b) => b.id) });
  expect(all.body).toEqual({ released: 3 });
  const twice = await post('/seat-blocks/release', { blockIds: [items[0].id] });
  expect(twice.body.error.details).toEqual({ reason: 'RELEASED', blockIds: [items[0].id] });
  const hist = await as(A.auth, request(app).get(`${S}/seats/${items[0].seatId}/history`));
  expect(hist.body.items.map((h) => h.newStatus)).toEqual(['AVAILABLE', 'BLOCKED']);

  const versions = await as(A.auth, request(app).get(`${S}/layouts`));
  const now = versions.body.items.find((l) => l.isCurrent);
  const today = (await as(A.auth, request(app).get(`${S}/layouts/${now.id}`))).body;
  const seatId = today.seats[0].id;
  // One block releases like many: the same 409 for one released before.
  const one = await as(A.auth, request(app).post(`${S}/seat-blocks/${items[0].id}/release`));
  expect(one.body.error).toEqual({ ...twice.body.error, requestId: one.body.error.requestId });
  // ends before the new version starts: it doesn't stop the publish
  const short = await post('/seat-blocks', {
    seatIds: [seatId],
    reason: 'HOUSE',
    fromUtc: at(0),
    toUtc: at(5),
  });
  expect(short.status).toBe(201);
  const d = await draft({ rowVersion: null, grid: { rows: 1, cols: 40 }, seats: seats(20) });
  const next = await post('/layouts/draft/publish', {
    rowVersion: d.body.rowVersion,
    effectiveFrom: date(10),
  });
  expect(next.status).toBe(200);
  const open = await post('/seat-blocks', {
    seatIds: [today.seats[1].id],
    reason: 'BROKEN',
    fromUtc: at(1),
    toUtc: null,
  });
  expect(open.body.error.details[0]).toMatchObject({ path: 'body.toUtc', type: 'date.max' });

  const usages = async () =>
    (await as(A.auth, request(app).get(`${S}/layouts`))).body.items.map((l) => l.usage);
  expect((await usages()).slice(0, 2)).toEqual(['SCHEDULED', 'IN_USE']);

  const back = await post(`/layouts/${next.body.id}/unschedule`, { rowVersion: next.body.rowVersion });
  expect(back.body).toMatchObject({ status: 'DRAFT', effectiveFrom: null });
  expect(back.body.seats).toHaveLength(20);
  expect((await as(A.auth, request(app).get(S))).body.capacity).toBe(40);

  // Again, and now a seat of it is blocked: part of the history, so it can't be taken back.
  const again = await post('/layouts/draft/publish', {
    rowVersion: back.body.rowVersion,
    effectiveFrom: date(10),
  });
  const used = await post('/seat-blocks', {
    seatIds: [again.body.seats[0].id],
    reason: 'BROKEN',
    fromUtc: at(11),
    toUtc: null,
  });
  expect(used.status).toBe(201);
  const refused = await post(`/layouts/${again.body.id}/unschedule`, { rowVersion: again.body.rowVersion });
  expect(refused.body.error.details).toEqual({ reason: 'SEATS_USED' });
});

test('D87: taking a version back waits for a block being created on it, and then refuses', async () => {
  const S = `/api/admin/screens/${screen.id}`;
  const post = (path, body) => as(A.auth, request(app).post(`${S}${path}`)).send(body);
  const date = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const left = (await as(A.auth, request(app).get(`${S}/seat-blocks?active=true`))).body.items;
  if (left.length) await post('/seat-blocks/release', { blockIds: left.map((b) => b.id) });
  const d = await draft({ rowVersion: null, grid: { rows: 1, cols: 40 }, seats: seats(5) });
  const v = (await post('/layouts/draft/publish', { rowVersion: d.body.rowVersion, effectiveFrom: date(20) }))
    .body;
  expect(v.status).toBe('PUBLISHED');

  // Pause the block after it checked its seats, before it writes.
  const db = getSequelize();
  const query = db.query.bind(db);
  let reached;
  let open;
  const paused = new Promise((r) => (reached = r));
  const gate = new Promise((r) => (open = r));
  const spy = jest.spyOn(db, 'query').mockImplementation(async (text, opts) => {
    const out = await query(text, opts);
    if (text === BLOCK_SEATS_SQL) {
      reached();
      await gate;
    }
    return out;
  });
  try {
    const blocking = post('/seat-blocks', {
      seatIds: [v.seats[0].id],
      reason: 'BROKEN',
      fromUtc: new Date(Date.now() + 21 * 864e5).toISOString(),
      toUtc: null,
    }).then((r) => r);
    await paused;
    const back = post(`/layouts/${v.id}/unschedule`, { rowVersion: v.rowVersion }).then((r) => r);
    await new Promise((r) => setTimeout(r, 500)); // let it get as far as it can
    open();
    expect((await blocking).status).toBe(201);
    expect((await back).body.error.details).toEqual({ reason: 'SEATS_USED' });
  } finally {
    open();
    spy.mockRestore();
  }
  const after = await as(A.auth, request(app).get(`${S}/layouts/${v.id}`));
  expect(after.body).toMatchObject({ status: 'PUBLISHED', isCurrent: true, effectiveFrom: date(20) });
});

test('S9: a house seat can break; its history says AVAILABLE once, after the last block, also when both are released at once', async () => {
  const S = `/api/admin/screens/${screen.id}`;
  const post = (path, body) => as(A.auth, request(app).post(`${S}${path}`)).send(body);
  const latest = (await as(A.auth, request(app).get(`${S}/layouts`))).body.items.find((v) => v.isCurrent);
  const seat = (await as(A.auth, request(app).get(`${S}/layouts/${latest.id}`))).body.seats[1];
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString();
  const block = (reason) =>
    post('/seat-blocks', { seatIds: [seat.id], reason, fromUtc: day(-1 / 24), toUtc: day(22) });
  const statuses = async () =>
    (await as(A.auth, request(app).get(`${S}/seats/${seat.id}/history`))).body.items.map((h) => h.newStatus);

  const [house, broken] = [await block('HOUSE'), await block('BROKEN')];
  expect([house.status, broken.status]).toEqual([201, 201]);
  expect((await block('BROKEN')).body.error.details.reason).toBe('OVERLAP');

  // Hold the first release right after its seat lock; the second must wait for it.
  const db = getSequelize();
  const query = db.query.bind(db);
  let reached;
  let open;
  let first = true;
  const paused = new Promise((r) => (reached = r));
  const gate = new Promise((r) => (open = r));
  const spy = jest.spyOn(db, 'query').mockImplementation(async (text, opts) => {
    const out = await query(text, opts);
    if (text === LOCK_BLOCKED_SEATS_SQL && first) {
      first = false;
      reached();
      await gate;
    }
    return out;
  });
  try {
    const one = post(`/seat-blocks/${house.body.items[0].id}/release`).then((r) => r);
    await paused;
    const two = post('/seat-blocks/release', { blockIds: [broken.body.items[0].id] }).then((r) => r);
    await new Promise((r) => setTimeout(r, 500)); // let it get as far as it can
    open();
    expect([(await one).status, (await two).status]).toEqual([200, 200]);
  } finally {
    open();
    spy.mockRestore();
  }
  expect(await statuses()).toEqual(['AVAILABLE', 'BLOCKED', 'BLOCKED', 'BLOCKED']);
});

test('a block that starts later leaves the seat AVAILABLE in the history, when it is made and when it is released', async () => {
  const S = `/api/admin/screens/${screen.id}`;
  const post = (path, body) => as(A.auth, request(app).post(`${S}${path}`)).send(body);
  const latest = (await as(A.auth, request(app).get(`${S}/layouts`))).body.items.find((v) => v.isCurrent);
  const seat = (await as(A.auth, request(app).get(`${S}/layouts/${latest.id}`))).body.seats[2];
  const fromUtc = new Date(Date.now() + 21 * 864e5).toISOString();
  const made = await post('/seat-blocks', { seatIds: [seat.id], reason: 'VIP', fromUtc, toUtc: null });
  expect(made.status).toBe(201);
  expect((await post(`/seat-blocks/${made.body.items[0].id}/release`)).status).toBe(200);
  const { items } = (await as(A.auth, request(app).get(`${S}/seats/${seat.id}/history`))).body;
  expect(items.map((h) => [h.oldStatus, h.newStatus, h.blockFromUtc])).toEqual([
    ['AVAILABLE', 'AVAILABLE', fromUtc],
    ['AVAILABLE', 'AVAILABLE', fromUtc],
  ]);
});

test('releasing a chair goes on through the couples of every layout version (D122)', async () => {
  const made = await as(A.auth, request(app).post('/api/admin/screens')).send({
    cinemaId: screen.cinemaId,
    code: 'S10',
    name: 'Screen 10',
    screenType: 'STANDARD',
  });
  expect(made.status).toBe(201);
  const S = `/api/admin/screens/${made.body.id}`;
  const post = (path, body) => as(A.auth, request(app).post(`${S}${path}`)).send(body);
  /** Three seats, two of them a couple, published from `effectiveFrom`. */
  const publish = async (couple, effectiveFrom) => {
    const list = seats(3).map((x) =>
      couple.includes(x.label) ? { ...x, type: 'COUPLE', coupleGroup: 1 } : x,
    );
    const d = await as(A.auth, request(app).put(`${S}/layouts/draft`)).send({
      rowVersion: null,
      grid: { rows: 1, cols: 40 },
      seats: list,
    });
    const res = await post('/layouts/draft/publish', { rowVersion: d.body.rowVersion, effectiveFrom });
    expect(res.status).toBe(200);
    return res.body;
  };
  const v1 = await publish(['A1', 'A2']);
  const blocks = await post('/seat-blocks', {
    seatIds: v1.seats.map((x) => x.id),
    reason: 'BROKEN',
    fromUtc: new Date(Date.now() - 36e5).toISOString(),
    toUtc: null,
  });
  expect(blocks.status).toBe(201);
  await publish(['A2', 'A3'], new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10));
  const active = async () => (await as(A.auth, request(app).get(`${S}/seat-blocks?active=true`))).body.total;
  expect(await active()).toBe(6);
  // A1 takes A2 with it in the first version, and A2 takes A3 in the second.
  const a1 = blocks.body.items.find((b) => b.seatLabel === 'A1');
  expect((await post(`/seat-blocks/${a1.id}/release`)).status).toBe(200);
  expect(await active()).toBe(0);
});

describe('blocks and layout versions beside shows on sale (D90, D92)', () => {
  let S;
  let ctx;
  let film;
  let v1;
  let v2;
  const post = (path, body) => as(A.auth, request(app).post(`${S}${path}`)).send(body);
  const get = async (path) => (await as(A.auth, request(app).get(path))).body;
  const date = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const at = (n, time = '00:30') => `${date(n)}T${time}:00.000Z`; // 00:30Z is 06:00 at the cinema
  const hourAgo = () => new Date(Date.now() - 36e5).toISOString();
  const own = (text, values = {}) => withTransaction(ctx, () => sql(text, { t: A.id, ...values }));
  const block = (seat, reason = 'BROKEN', extra = {}) =>
    post('/seat-blocks', { seatIds: [seat.id], reason, fromUtc: at(1), toUtc: null, ...extra });
  const row = async (show, seat) =>
    (
      await own(
        'SELECT Status, SeatBlockId, BlockReason FROM dbo.ShowSeat WHERE TenantId = :t AND ShowId = :show AND SeatId = :seat',
        { show, seat: seat.id },
      )
    )[0];
  const copies = (layout) =>
    own(
      `SELECT s.Label, b.CarriedFromId, b.FromUtc, b.ReleasedAtUtc FROM dbo.SeatBlock b
         JOIN dbo.Seat s ON s.TenantId = b.TenantId AND s.Id = b.SeatId
        WHERE b.TenantId = :t AND s.ScreenLayoutId = :l AND b.CarriedFromId IS NOT NULL ORDER BY s.Label`,
      { l: layout.id },
    );
  const saveDraft = async (list) => {
    const now = (await get(`${S}/layouts`)).items.find((l) => l.status === 'DRAFT');
    const res = await as(A.auth, request(app).put(`${S}/layouts/draft`)).send({
      rowVersion: now ? now.rowVersion : null,
      grid: { rows: 1, cols: 40 },
      seats: list,
    });
    expect(res.status).toBe(200);
    return res.body;
  };

  /** An open show on a layout, `n` days from now at 15:30 cinema time, with a row for every seat. */
  async function onSale(layout, n) {
    const [show] = await own(
      `INSERT INTO dbo.Show (TenantId, CinemaId, ScreenId, MovieId, LanguageId, MovieFormatId, CensorRatingId, ScreenLayoutId,
              BusinessDate, StartsAtUtc, EndsAtUtc, DurationMinutes, IntervalMinutes, CleaningMinutes, Status, OpenedAtUtc)
       OUTPUT INSERTED.Id AS id
       SELECT :t, sc.CinemaId, sc.Id, m.Id, :language, :format, m.CensorRatingId, :layout, :day, :starts, :ends, 120, 15, 15,
              'OPEN', SYSUTCDATETIME()
         FROM dbo.Screen sc JOIN dbo.Movie m ON m.TenantId = sc.TenantId AND m.Id = :movie
        WHERE sc.TenantId = :t AND sc.Id = :screen`,
      {
        language: film.languageId,
        format: film.movieFormatId,
        movie: film.movieId,
        screen: film.screenId,
        layout: layout.id,
        day: date(n),
        starts: new Date(at(n, '10:00')),
        ends: new Date(at(n, '12:15')),
      },
    );
    await own(
      `INSERT INTO dbo.ShowSeat (ShowId, SeatId, TenantId, SeatCategoryId, Status, BlockedOnline, BlockedPos)
       SELECT :show, s.Id, s.TenantId, s.SeatCategoryId, 'AVAILABLE', 0, 0 FROM dbo.Seat s
        WHERE s.TenantId = :t AND s.ScreenLayoutId = :layout`,
      { show: show.id, layout: layout.id },
    );
    return show.id;
  }

  beforeAll(async () => {
    ctx = { tenantId: A.id, userId: A.adminId, cinemaIds: null, requestId: 'screens-test' };
    const res = await as(A.auth, request(app).post('/api/admin/screens')).send({
      cinemaId: screen.cinemaId,
      code: 'S9',
      name: 'Screen 9',
      screenType: 'STANDARD',
    });
    expect(res.status).toBe(201);
    S = `/api/admin/screens/${res.body.id}`;
    film = await showableFilm(app, A.auth, [res.body.id], 'BLOCKS');
    const d = await saveDraft(seats(6));
    v1 = (await post('/layouts/draft/publish', { rowVersion: d.rowVersion })).body;
    expect(v1.status).toBe('PUBLISHED');
  });

  test('a booked seat refuses the block, a held one is blocked and listed, and a release stores the next block', async () => {
    const [a1, a2, a3] = v1.seats;
    const [near, far] = [await onSale(v1, 3), await onSale(v1, 30)];
    await takeSeats(ctx, { showId: near, seatIds: [a2.id], booked: true });
    // ran out, but its payment may still be confirmed
    await takeSeats(ctx, { showId: near, seatIds: [a3.id], expiresInSeconds: -60 });
    // Closed early: its ticket holders still come.
    await own("UPDATE dbo.Show SET Status = 'CLOSED' WHERE TenantId = :t AND Id = :show", { show: near });
    const refused = await post('/seat-blocks', {
      seatIds: [a1.id, a2.id],
      reason: 'BROKEN',
      fromUtc: at(1),
      toUtc: null,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toEqual({
      reason: 'SEATS_BOOKED',
      seats: ['A2'],
      shows: [{ id: near, startsAtUtc: at(3, '10:00') }],
    });
    expect((await get(`${S}/seat-blocks`)).total).toBe(0);
    expect(await row(near, a1)).toMatchObject({ SeatBlockId: null, BlockReason: null });
    await own("UPDATE dbo.Show SET Status = 'OPEN' WHERE TenantId = :t AND Id = :show", { show: near });

    const held = await block(a3);
    expect(held.status).toBe(201);
    expect(held.body.heldSeats).toEqual([{ showId: near, seatLabel: 'A3' }]);
    expect(await row(near, a3)).toMatchObject({ Status: 'HELD', BlockReason: 'BROKEN' });

    const vip = (await block(a1, 'VIP')).body.items[0];
    // Only the near show is in this one's time.
    const broken = (await block(a1, 'BROKEN', { toUtc: at(10) })).body.items[0];
    expect([await row(near, a1), await row(far, a1)].map((r) => r.BlockReason)).toEqual(['BROKEN', 'VIP']);
    expect((await post(`/seat-blocks/${broken.id}/release`)).status).toBe(200);
    expect(await row(near, a1)).toMatchObject({ BlockReason: 'VIP' });
    const done = await post('/seat-blocks/release', { blockIds: [vip.id, held.body.items[0].id] });
    expect(done.body).toEqual({ released: 2 });
    for (const show of [near, far])
      expect(await row(show, a1)).toEqual({ Status: 'AVAILABLE', SeatBlockId: null, BlockReason: null });
    expect(await row(near, a3)).toMatchObject({ Status: 'HELD', SeatBlockId: null });
  });

  test('publishing carries blocks by label, asks about moved seats and refuses lost ones', async () => {
    const [a1, , a3, , a5, a6] = v1.seats;
    const open = (await block(a1, 'BROKEN', { fromUtc: hourAgo() })).body.items[0];
    const late = (await block(a5, 'HOUSE', { fromUtc: at(20), toUtc: at(25) })).body.items[0];
    expect((await block(a3, 'VIP', { toUtc: at(10) })).status).toBe(201); // over when the next version starts
    const lost = (await block(a6)).body.items[0];
    // A6 is gone and A5 is one place further.
    const list = seats(5).map((x) => (x.label === 'A5' ? { ...x, x: 5 } : x));
    const d = await saveDraft(list);
    const publish = (extra) =>
      post('/layouts/draft/publish', { rowVersion: d.rowVersion, effectiveFrom: date(10), ...extra });
    expect((await publish()).body.error.details).toEqual({ reason: 'ACTIVE_BLOCKS', seats: ['A6'] });
    expect((await post(`/seat-blocks/${lost.id}/release`)).status).toBe(200);
    expect((await publish()).body.error.details).toEqual({
      reason: 'BLOCKED_SEATS_MOVED',
      moved: [{ label: 'A5', from: { x: 4, y: 0 }, to: { x: 5, y: 0 } }],
    });
    expect((await publish({ confirmMovedBlocks: ['A1', 'A5'] })).status).toBe(409);
    const ok = await publish({ confirmMovedBlocks: ['A5'] });
    expect(ok.status).toBe(200);
    v2 = ok.body;
    expect(
      (await copies(v2)).map((c) => [c.Label, Number(c.CarriedFromId), c.FromUtc.toISOString()]),
    ).toEqual([
      ['A1', open.id, at(10)],
      ['A5', late.id, at(20)],
    ]);
  });

  test('a version is taken back only without shows; its copies go and its seats can be edited again', async () => {
    const show = await onSale(v2, 12);
    const back = () => post(`/layouts/${v2.id}/unschedule`, { rowVersion: v2.rowVersion });
    expect((await back()).body.error.details).toEqual({ reason: 'SHOWS_EXIST' });
    const { rowVersion } = await get(`/api/admin/shows/${show}`);
    const cancelled = await as(A.auth, request(app).post(`/api/admin/shows/${show}/cancel`)).send({
      rowVersion,
    });
    expect(cancelled.status).toBe(200);
    expect((await back()).body).toMatchObject({ id: v2.id, status: 'DRAFT' });
    expect(await copies(v2)).toEqual([]);
    expect((await get(`${S}/seat-blocks?active=true`)).total).toBe(3); // the originals carry on

    // Nothing points at its seats any more: they are replaced, and the version is published again.
    const d = await saveDraft(seats(6));
    v2 = (await post('/layouts/draft/publish', { rowVersion: d.rowVersion, effectiveFrom: date(10) })).body;
    expect((await copies(v2)).map((c) => c.Label)).toEqual(['A1', 'A5']);
  });

  test('releasing a copy releases the original and every copy, with one history row, read from both seats', async () => {
    const d = await saveDraft(seats(6));
    const v3 = (await post('/layouts/draft/publish', { rowVersion: d.rowVersion, effectiveFrom: date(15) }))
      .body;
    const show = await onSale(v1, 5);
    const again = (await block(v1.seats[3], 'VIP', { toUtc: at(9) })).body.items[0]; // another seat: stays
    const list = (await get(`${S}/seat-blocks?active=true&pageSize=100`)).items.filter(
      (b) => b.seatLabel === 'A1',
    );
    expect(list).toHaveLength(3);
    const copy = list.find((b) => b.seatId === v3.seats[0].id);
    expect((await post(`/seat-blocks/${copy.id}/release`)).body).toMatchObject({
      id: copy.id,
      carriedFromId: list.find((b) => b.carriedFromId === null).id,
    });
    const left = (await get(`${S}/seat-blocks?active=true&pageSize=100`)).items;
    expect(left.some((b) => b.seatLabel === 'A1')).toBe(false);
    expect(left.some((b) => b.id === again.id)).toBe(true);
    expect(await row(show, v1.seats[0])).toMatchObject({ SeatBlockId: null });
    const [first, last] = [v1.seats[0], v3.seats[0]];
    const [old, now] = [
      await get(`${S}/seats/${first.id}/history`),
      await get(`${S}/seats/${last.id}/history`),
    ];
    expect(now.items.map((h) => h.newStatus)).toEqual(['AVAILABLE', 'BLOCKED']);
    expect(old.items.slice(0, 2).map((h) => h.id)).toEqual(now.items.map((h) => h.id));

    // Another block on the seat of a later version keeps the chair blocked.
    const a5 = v3.seats[4];
    const house = left.find((b) => b.seatId === a5.id);
    expect((await block(a5, 'BROKEN', { fromUtc: hourAgo() })).status).toBe(201);
    expect((await post(`/seat-blocks/${house.id}/release`)).status).toBe(200);
    const [latest] = (await get(`${S}/seats/${a5.id}/history`)).items;
    expect(latest).toMatchObject({ newStatus: 'BLOCKED', reason: 'HOUSE' });
  });

  test('a version whose days are over is in use while a future show uses it, up to that show', async () => {
    const usage = async () => (await get(`${S}/layouts`)).items.find((l) => l.id === v1.id).usage;
    // The last show on it is 30 days ahead (first test).
    await own(
      'UPDATE dbo.ScreenLayout SET EffectiveFromDate = :from, EffectiveToDate = :to WHERE TenantId = :t AND Id = :id',
      { from: date(-20), to: date(-5), id: v1.id },
    );
    expect(await usage()).toBe('IN_USE');
    const seat = v1.seats[3];
    const over = await block(seat, 'BROKEN', { toUtc: at(33) });
    expect(over.body.error.details[0]).toMatchObject({ path: 'body.toUtc', type: 'date.max' });
    expect((await block(seat, 'BROKEN', { toUtc: at(31) })).status).toBe(201);
    // A show that ends after the next business day has begun can be blocked to its end, not further.
    await own(
      'UPDATE dbo.Show SET EndsAtUtc = :end WHERE TenantId = :t AND ScreenLayoutId = :id AND EndsAtUtc > SYSUTCDATETIME()',
      { end: at(33), id: v1.id },
    );
    expect((await block(seat, 'BROKEN', { fromUtc: at(32), toUtc: at(33, '00:31') })).status).toBe(400);
    expect((await block(seat, 'BROKEN', { fromUtc: at(32), toUtc: at(33) })).status).toBe(201);
    await own(
      'UPDATE dbo.Show SET EndsAtUtc = DATEADD(HOUR, -1, SYSUTCDATETIME()), StartsAtUtc = DATEADD(HOUR, -3, SYSUTCDATETIME()) WHERE TenantId = :t AND ScreenLayoutId = :id',
      {
        id: v1.id,
      },
    );
    expect(await usage()).toBeNull();
  });

  test('blocking on one version names the same labels still on sale on another (D111)', async () => {
    const show = await onSale(v1, 12); // sold on the old version after the new one starts
    const [, a2] = v2.seats;
    const other = { screenLayoutId: v1.id, version: v1.version, seatLabels: ['A2'] };
    const made = async (seat, reason, extra) => {
      const res = await block(seat, reason, { fromUtc: at(11), toUtc: at(13), ...extra });
      expect(res.status).toBe(201);
      expect((await post(`/seat-blocks/${res.body.items[0].id}/release`)).status).toBe(200);
      return res.body.otherLayouts;
    };
    expect(await made(a2, 'BROKEN')).toEqual([other]);
    expect(await made(a2, 'BROKEN', { fromUtc: at(13), toUtc: at(15) })).toEqual([]); // after that show
    // Seats of both versions in one request: the one asked for on v2 is still named on v1.
    const both = await post('/seat-blocks', {
      seatIds: [a2.id, v1.seats[2].id],
      reason: 'BROKEN',
      fromUtc: at(11),
      toUtc: at(13),
    });
    expect(both.body.otherLayouts).toEqual([other]);
    const blockIds = both.body.items.map((b) => b.id);
    expect((await post('/seat-blocks/release', { blockIds })).status).toBe(200);
    // Blocked there already: only a broken chair is worth naming beside another block.
    const old = (await block(v1.seats[1], 'VIP', { fromUtc: at(11), toUtc: at(13) })).body.items[0];
    expect(await made(a2, 'HOUSE')).toEqual([]);
    expect(await made(a2, 'BROKEN')).toEqual([other]);
    expect((await post(`/seat-blocks/${old.id}/release`)).status).toBe(200);
    const { rowVersion } = await get(`/api/admin/shows/${show}`);
    const gone = await as(A.auth, request(app).post(`/api/admin/shows/${show}/cancel`)).send({ rowVersion });
    expect(gone.status).toBe(200);
    expect(await made(a2, 'BROKEN')).toEqual([]);
  });
});
