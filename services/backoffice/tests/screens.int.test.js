'use strict';
// Screens and seat layouts against real SQL Server (RLS on): a 1,000-seat draft goes in with one
// OPENJSON statement (no 2,100-parameter failure) in the same number of queries as 10 seats; the
// filtered unique indexes keep one draft and one current version; the seat map is one query;
// seat blocks write history; another tenant sees nothing.
const request = require('supertest');
const { closeDb, getSequelize, withSystemContext } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { setup, sql } = require('./intSetup');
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
    fromUtc: new Date(Date.now() + 864e5).toISOString(),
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
    post('/seat-blocks', { seatIds: [seat.id], reason, fromUtc: day(21), toUtc: day(22) });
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
