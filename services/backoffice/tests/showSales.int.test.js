'use strict';
// Opening and cancelling shows on real SQL Server (RLS on): the seats, blocks and quotas an opened show gets,
// and what happens when two people act on it at once (booking-engine.md → Seat state, D90, D97, D105).
const request = require('supertest');
const { closeDb, withTransaction, getModels } = require('@cbp/db');
const { setup, sql, showableFilm, NO_TAX } = require('./intSetup');

let app;
let A;
let ctx;
let screenId;
let cinemaId;
let gold;
let silver;
let film;
let web;
let seats;
let hour = 7;
const as = (req) => req.set('Authorization', A.auth);
const ok = (res, status = 200) => {
  expect([res.status, res.body]).toEqual([status, expect.anything()]);
  return res.body;
};
const post = async (path, body, status = 201) =>
  ok(await as(request(app).post(`/api/admin${path}`)).send(body), status);
const put = async (path, body) => ok(await as(request(app).put(`/api/admin${path}`)).send(body));
const get = async (path) => ok(await as(request(app).get(`/api/admin${path}`)));
const act = (show, name) =>
  as(request(app).post(`/api/admin/shows/${show.id}/${name}`)).send({ rowVersion: show.rowVersion });
const rows = (text, extra) => withTransaction(ctx, () => sql(text, { t: A.id, ...extra }));

/** A priced draft in the next free three hours of the day. */
const draft = (extra) => {
  const time = `${String((hour += 3) % 24).padStart(2, '0')}:00`;
  return post('/shows', {
    ...film,
    time,
    prices: [gold, silver].map((seatCategoryId) => ({ seatCategoryId, pricePaise: 20000 })),
    ...extra,
  });
};

beforeAll(async () => {
  // The client's own procedure: clientProcedures.int.test.js.
  ({
    app,
    tenants: [A],
  } = await setup(1, {}, { procedures: NO_TAX }));
  ctx = { tenantId: A.id, userId: A.adminId, cinemaIds: null, requestId: 'sales-test' };
  const [geo] = await sql(
    `SELECT TOP 1 c.CityId, c.StateId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId
       FROM Master.City c JOIN Master.State s ON s.StateId = c.StateId
      WHERE c.IsActive = 1 AND s.GSTStateCode = '27' ORDER BY c.CityId`,
  );
  const company = await post('/masters/companies', {
    name: 'Sales Co',
    shortName: 'Sales',
    companyType: 'PRIVATE_LIMITED',
    pan: 'SALES1234S',
  });
  cinemaId = (
    await post('/cinemas', {
      companyId: company.id,
      code: 'SALE1',
      name: 'Sales Cinema',
      stateId: geo.StateId,
      cityId: geo.CityId,
      addressLine1: 'Main Road',
      timeZoneId: geo.TimeZoneId,
    })
  ).id;
  gold = (await post('/masters/seat-categories', { name: 'Gold', code: 'GOLD', colorHex: '#FFAA00' })).id;
  silver = (
    await post('/masters/seat-categories', {
      name: 'Silver',
      code: 'SILVER',
      colorHex: '#CCCCCC',
      showOnline: false,
    })
  ).id;
  screenId = (await post('/screens', { cinemaId, code: 'S1', name: 'Screen 1', screenType: 'STANDARD' })).id;
  // A1–A3 gold, A4 silver.
  const seat = (number) => ({
    row: 'A',
    number,
    label: `A${number}`,
    x: number - 1,
    y: 0,
    seatCategoryId: number === 4 ? silver : gold,
    type: 'NORMAL',
    coupleGroup: null,
  });
  const layout = await put(`/screens/${screenId}/layouts/draft`, {
    rowVersion: null,
    grid: { rows: 1, cols: 4 },
    seats: [1, 2, 3, 4].map(seat),
  });
  ({ seats } = await post(
    `/screens/${screenId}/layouts/draft/publish`,
    { rowVersion: layout.rowVersion },
    200,
  ));
  film = await showableFilm(app, A.auth, [screenId], 'SALE');
  [web] = (await get('/masters/sales-channels?pageSize=100')).items.filter(
    (c) => c.channelType === 'ONLINE' && c.allowedModules.includes('TICKETING'),
  );
  await rows(
    `INSERT INTO dbo.SeatChannelRule (TenantId, CinemaId, ScreenId, SeatCategoryId, SeatLabel, BlockFor)
     VALUES (:t, :c, :s, NULL, 'A1', 'ONLINE'), (:t, :c, NULL, :gold, NULL, 'POS'), (:t, :c, :s, NULL, 'A9', 'ONLINE');
     INSERT INTO dbo.OnlineSeatRule (TenantId, ScreenId, SeatCategoryId, SalesChannelId, ReleaseMinutesBeforeShow, MaxOnlinePercent)
     VALUES (:t, :s, :gold, :web, NULL, 50), (:t, :s, :silver, :web, 60, NULL)`,
    { c: cinemaId, s: screenId, gold, silver, web: web.id },
  );
});
afterAll(() => closeDb());

const seatRows = (id) =>
  rows(
    `SELECT s.Label, x.Status, x.BlockedOnline, x.BlockedPos, x.BlockReason FROM dbo.ShowSeat x
       JOIN dbo.Seat s ON s.TenantId = x.TenantId AND s.Id = x.SeatId WHERE x.TenantId = :t AND x.ShowId = :id ORDER BY s.Label`,
    { id },
  );
const quotaRows = (id) =>
  rows(
    `SELECT SeatCategoryId, OpensAtUtc, LimitSeats, UsedSeats FROM dbo.ShowOnlineQuota
      WHERE TenantId = :t AND ShowId = :id ORDER BY SeatCategoryId`,
    { id },
  );

test('an opened show has every seat of its layout with the rules, the strongest block and the quotas', async () => {
  const show = await draft();
  const start = Date.parse(show.startsAtUtc);
  const block = (label, reason, from, to) =>
    post(`/screens/${screenId}/seat-blocks`, {
      seatIds: [seats.find((s) => s.label === label).id],
      reason,
      fromUtc: new Date(start + from * 36e5).toISOString(),
      toUtc: to === null ? null : new Date(start + to * 36e5).toISOString(),
    });
  await block('A2', 'VIP', -1, 1);
  await block('A2', 'BROKEN', 1, 2);
  await block('A3', 'HOUSE', -5, 0); // ends as the show starts: doesn't cover it

  const open = ok(await act(show, 'open'));
  expect(open.status).toBe('OPEN');
  const seat = (Label, BlockedOnline, BlockedPos, BlockReason = null) => ({
    Label,
    Status: 'AVAILABLE',
    BlockedOnline,
    BlockedPos,
    BlockReason,
  });
  expect(await seatRows(show.id)).toEqual([
    seat('A1', true, true),
    seat('A2', false, true, 'BROKEN'),
    seat('A3', false, true),
    seat('A4', true, false), // the category isn't shown online
  ]);
  const quotas = (await quotaRows(show.id)).sort((a, b) => a.SeatCategoryId - b.SeatCategoryId);
  expect(quotas).toEqual([
    { SeatCategoryId: gold, OpensAtUtc: null, LimitSeats: 1, UsedSeats: 0 }, // half of 3, rounded down
    { SeatCategoryId: silver, OpensAtUtc: new Date(start - 36e5), LimitSeats: null, UsedSeats: 0 },
  ]);

  // Off sale nothing is left, and it opens again.
  const off = ok(await act(open, 'take-off-sale'));
  expect([(await seatRows(show.id)).length, (await quotaRows(show.id)).length]).toEqual([0, 0]);
  const again = ok(await act(off, 'open'));
  expect(await seatRows(show.id)).toHaveLength(4);
  const cancelled = ok(await act(again, 'cancel'));
  expect(cancelled).toMatchObject({ status: 'CANCELLED', screenLayoutId: null });
  expect(await seatRows(show.id)).toHaveLength(0);
});

test('a sold seat keeps the show; everything of the refused change is undone', async () => {
  const open = ok(await act(await draft(), 'open'));
  await withTransaction(ctx, () =>
    getModels().ShowSeat.update(
      { Status: 'BOOKED', BookingId: 1 },
      { where: { TenantId: A.id, ShowId: open.id, SeatId: seats[0].id } },
    ),
  );
  for (const name of ['take-off-sale', 'cancel'])
    expect(ok(await act(open, name), 409).error.details).toEqual({ reason: 'SEATS_SOLD' });
  expect(await get(`/shows/${open.id}`)).toEqual(open);
  expect(ok(await act(open, 'close')).status).toBe('CLOSED');
});

test('two people open the same show: its seats are made once', async () => {
  const show = await draft();
  const both = await Promise.all([act(show, 'open'), act(show, 'open')]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await seatRows(show.id)).toHaveLength(4);
});

test('a price cleared while the show is being opened never leaves an open show without it (D97)', async () => {
  const show = await draft();
  const [opened, cleared] = await Promise.all([
    act(show, 'open'),
    as(request(app).put(`/api/admin/shows/${show.id}`)).send({
      ...film,
      time: show.time,
      rowVersion: show.rowVersion,
      prices: [],
    }),
  ]);
  expect([opened.status, cleared.status].sort()).toEqual([200, 409]);
  const now = await get(`/shows/${show.id}`);
  expect([now.status, now.prices.length]).toEqual(opened.status === 200 ? ['OPEN', 2] : ['DRAFT', 0]);
});

test('prices and channels change while it sells', async () => {
  const open = ok(await act(await draft(), 'open'));
  const prices = [gold, silver].map((seatCategoryId, i) => ({
    seatCategoryId,
    pricePaise: 20000 + i * 1000,
    price3dPaise: null,
  }));
  const saved = await put(`/shows/${open.id}/sales`, {
    rowVersion: open.rowVersion,
    prices,
    salesChannels: [{ salesChannelId: web.id, isOpen: false }],
  });
  expect(saved.prices).toEqual(prices);
  expect(saved.salesChannels.find((c) => c.salesChannelId === web.id).isOpen).toBe(false);
  expect((await get(`/shows/${open.id}/price-history`)).items).toHaveLength(3);
});
