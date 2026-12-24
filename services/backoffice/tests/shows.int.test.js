'use strict';
// The show tables and the screen lock against real SQL Server (RLS on): what the database itself refuses,
// and that everything touching one screen goes one after the other (D90, D91, D97).
const request = require('supertest');
const { closeDb, withTransaction, withSystemContext, getModels, withTenant } = require('@cbp/db');
const { setup, sql } = require('./intSetup');
const { migratorSequelize } = require('../../../scripts/integration/migrator');
const { lockScreen, lockScreens } = require('../src/services/screenLock');

let app;
let A;
let B;
let ctx;
let cinemaId;
let screens;
let categoryId;
let layout;
let base;
const as = (auth, req) => req.set('Authorization', auth);
const ok = (res, status = 201) => {
  expect([res.status, res.body]).toEqual([status, expect.anything()]);
  return res.body;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  ({
    app,
    tenants: [A, B],
  } = await setup(2));
  ctx = { tenantId: A.id, userId: A.adminId, cinemaIds: null, requestId: 'shows-test' };
  const [geo] = await sql(
    `SELECT TOP 1 c.CityId, c.StateId, (SELECT TOP 1 TimeZoneId FROM Master.TimeZone WHERE TimeZoneCode = 'Asia/Kolkata') AS TimeZoneId
       FROM Master.City c WHERE c.IsActive = 1 ORDER BY c.CityId`,
  );
  const post = (url, body) => as(A.auth, request(app).post(`/api/admin${url}`)).send(body);
  const company = ok(
    await post('/masters/companies', {
      name: 'Show Co',
      shortName: 'Show',
      companyType: 'PRIVATE_LIMITED',
      pan: 'SHOWP1234S',
    }),
  );
  cinemaId = ok(
    await post('/cinemas', {
      companyId: company.id,
      code: 'SHOWC',
      name: 'Show Cinema',
      stateId: geo.StateId,
      cityId: geo.CityId,
      addressLine1: 'Main Road',
      timeZoneId: geo.TimeZoneId,
    }),
  ).id;
  categoryId = ok(
    await post('/masters/seat-categories', { name: 'Gold', code: 'GOLD', colorHex: '#FFAA00' }),
  ).id;
  screens = [];
  for (const n of [1, 2])
    screens.push(
      ok(await post('/screens', { cinemaId, code: `S${n}`, name: `Screen ${n}`, screenType: 'STANDARD' })),
    );
  const seat = (number) => ({
    row: 'A',
    number,
    label: `A${number}`,
    x: number - 1,
    y: 0,
    seatCategoryId: categoryId,
    type: 'NORMAL',
    coupleGroup: null,
  });
  const draft = ok(
    await as(A.auth, request(app).put(`/api/admin/screens/${screens[0].id}/layouts/draft`)).send({
      rowVersion: null,
      grid: { rows: 1, cols: 2 },
      seats: [seat(1), seat(2)],
    }),
    200,
  );
  layout = ok(
    await post(`/screens/${screens[0].id}/layouts/draft/publish`, { rowVersion: draft.rowVersion }),
    200,
  );
  const [refs] = await sql(
    `SELECT (SELECT MIN(Id) FROM dbo.CensorRating) AS censor, (SELECT MIN(Id) FROM dbo.Language) AS lang,
            (SELECT MIN(Id) FROM dbo.MovieFormat) AS format`,
  );
  const [movie] = await withTransaction(ctx, () =>
    sql(
      `INSERT INTO dbo.Movie (TenantId, Code, Title, DurationMinutes, CensorRatingId, ReleaseDate, FilmType)
       OUTPUT INSERTED.Id AS id VALUES (:t, 'FILM', N'A film', 120, :censor, '2026-01-01', 'OTHERS')`,
      { t: A.id, censor: refs.censor },
    ),
  );
  base = {
    TenantId: A.id,
    CinemaId: cinemaId,
    ScreenId: screens[0].id,
    MovieId: movie.id,
    LanguageId: refs.lang,
    MovieFormatId: refs.format,
    CensorRatingId: refs.censor,
    BusinessDate: '2027-01-10',
    StartsAtUtc: new Date('2027-01-10T10:00:00Z'),
    EndsAtUtc: new Date('2027-01-10T12:15:00Z'),
    DurationMinutes: 120,
    IntervalMinutes: 15,
    CleaningMinutes: 15,
  };
});
afterAll(() => closeDb());

const createShow = (extra = {}) => withTransaction(ctx, () => getModels().Show.create({ ...base, ...extra }));
const opened = () => ({ Status: 'OPEN', ScreenLayoutId: layout.id, OpenedAtUtc: new Date() });

describe('what the database refuses', () => {
  test('a draft has nothing of an opened show, and an open one has its layout', async () => {
    const draft = await createShow();
    expect(draft).toMatchObject({ Status: 'DRAFT', TrailerMinutes: 0, BookingClosesMinutesBefore: 10 });
    const open = await createShow(opened());
    await expect(createShow({ Status: 'OPEN' })).rejects.toThrow('CK_Show_Opened');
    await expect(createShow({ ...opened(), Status: 'DRAFT' })).rejects.toThrow('CK_Show_DraftClean');
    await expect(createShow({ Status: 'CANCELLED' })).rejects.toThrow('CK_Show_Cancelled');
    await expect(createShow({ EndsAtUtc: base.StartsAtUtc })).rejects.toThrow('CK_Show_Times');
    // The layout belongs to screen 1, not to screen 2.
    await expect(createShow({ ...opened(), ScreenId: screens[1].id })).rejects.toThrow(
      'FK_Show_ScreenLayout',
    );
    // Another company sees neither.
    const seen = await withTransaction({ ...ctx, tenantId: B.id }, () =>
      sql('SELECT Id FROM dbo.Show WHERE Id IN (:ids)', { ids: [draft.Id, open.Id] }),
    );
    expect(seen).toEqual([]);
  });

  test('a seat of a show: sale and block state are each complete or empty', async () => {
    const show = await createShow(opened());
    const [seat, other] = layout.seats;
    const add = (extra, seatId = seat.id) =>
      withTransaction(ctx, () =>
        getModels().ShowSeat.create({
          ShowId: show.Id,
          SeatId: seatId,
          TenantId: A.id,
          SeatCategoryId: categoryId,
          Status: 'AVAILABLE',
          BlockedOnline: false,
          BlockedPos: false,
          UpdatedAtUtc: new Date(),
          ...extra,
        }),
      );
    const block = ok(
      await as(A.auth, request(app).post(`/api/admin/screens/${screens[0].id}/seat-blocks`)).send({
        seatIds: [seat.id],
        reason: 'HOUSE',
        fromUtc: new Date(Date.now() + 864e5).toISOString(),
        toUtc: null,
      }),
    ).items[0];
    await expect(add({ Status: 'HELD' })).rejects.toThrow('CK_ShowSeat_Sale');
    await expect(add({ Status: 'BOOKED' })).rejects.toThrow('CK_ShowSeat_Sale');
    await expect(add({ SeatBlockId: block.id })).rejects.toThrow('CK_ShowSeat_Block');
    // A block of another seat can't cover this one.
    await expect(add({ SeatBlockId: block.id, BlockReason: 'HOUSE' }, other.id)).rejects.toThrow(
      'FK_ShowSeat_SeatBlock',
    );
    await add({ SeatBlockId: block.id, BlockReason: 'HOUSE' });
    await expect(add({})).rejects.toThrow();
  });

  test('price history is append-only; a price is never negative', async () => {
    const show = await createShow();
    const key = { TenantId: A.id, ShowId: show.Id, SeatCategoryId: categoryId };
    await withTransaction(ctx, () =>
      getModels().PriceHistory.create({
        ...key,
        NewPricePaise: 25000,
        Source: 'MANUAL',
        ChangedAtUtc: new Date(),
      }),
    );
    await expect(
      withTransaction(ctx, () =>
        getModels().PriceHistory.update(
          { NewPricePaise: 1 },
          { where: withTenant(ctx, { ShowId: show.Id }) },
        ),
      ),
    ).rejects.toThrow('append-only');
    await expect(
      withTransaction(ctx, () => getModels().ShowPrice.create({ ...key, PricePaise: -1 })),
    ).rejects.toThrow('CK_ShowPrice_Price');
  });

  test('ShowSeat never swaps its row locks for a table lock', async () => {
    const migrator = migratorSequelize();
    try {
      const [[row]] = await migrator.query(
        "SELECT lock_escalation_desc AS d FROM sys.tables WHERE object_id = OBJECT_ID('dbo.ShowSeat')",
      );
      expect(row.d).toBe('DISABLE');
    } finally {
      await migrator.close();
    }
  });
});

describe('the screen lock', () => {
  /** Holds the locks until open(); `held` resolves once it has them. */
  function hold(ids, c = ctx) {
    let open;
    let reached;
    const opened = new Promise((r) => (open = r));
    const held = new Promise((r) => (reached = r));
    const done = withTransaction(c, async () => {
      await lockScreens(c, ids);
      reached();
      await opened;
    });
    return { held, open, done };
  }
  const tracked = (p) => {
    const s = { done: false };
    s.result = p.then((r) => ((s.done = true), r));
    return s;
  };

  test('blocking, releasing, publishing and deactivating wait for it; another screen and company do not', async () => {
    const id = screens[0].id;
    const url = `/api/admin/screens/${id}`;
    const block = (n) => ({
      seatIds: [layout.seats[1].id],
      reason: 'VIP',
      fromUtc: new Date(Date.now() + n * 864e5).toISOString(),
      toUtc: new Date(Date.now() + (n + 1) * 864e5).toISOString(),
    });
    const send = (path, body) => as(A.auth, request(app).post(`${url}${path}`)).send(body);
    const first = ok(await send('/seat-blocks', block(30))).items[0];
    // Publishing changed the screen (its capacity), so read its version again.
    const now = ok(await as(A.auth, request(app).get(url)), 200);
    const h = hold([id]);
    await h.held;
    const waiting = [
      send('/seat-blocks', block(40)),
      send(`/seat-blocks/${first.id}/release`),
      send('/layouts/draft/publish', { rowVersion: layout.rowVersion }),
      send(`/layouts/${layout.id}/unschedule`, { rowVersion: layout.rowVersion }),
      send('/deactivate', { rowVersion: now.rowVersion }),
    ].map((r) => tracked(r.then((x) => x)));
    try {
      await withTransaction(ctx, () => lockScreen(ctx, screens[1].id));
      const other = { ...ctx, tenantId: B.id };
      await withTransaction(other, () => lockScreen(other, id));
      await wait(700);
      expect(waiting.map((w) => w.done)).toEqual([false, false, false, false, false]);
    } finally {
      h.open();
      await h.done;
    }
    const answers = await Promise.all(waiting.map((w) => w.result));
    // Publishing has no draft (404) and the version is already in use (409): refused only after the wait.
    expect(answers.map((r) => r.status)).toEqual([201, 200, 404, 409, 200]);
  });

  test('two screens asked for in opposite order never deadlock', async () => {
    const [x, y] = screens.map((s) => s.id);
    const run = (ids) =>
      withTransaction(ctx, async () => {
        await lockScreens(ctx, ids);
        await wait(20);
      });
    await Promise.all([run([x, y]), run([y, x]), run([x, y]), run([y, x])]);
  });

  test('after five seconds the answer is 503 SERVICE_BUSY', async () => {
    const h = hold([screens[1].id]);
    await h.held;
    try {
      await expect(withTransaction(ctx, () => lockScreen(ctx, screens[1].id))).rejects.toMatchObject({
        status: 503,
        code: 'SERVICE_BUSY',
      });
    } finally {
      h.open();
      await h.done;
    }
  });
});

test('a carried block names its original once per seat (D92)', async () => {
  const [row] = await withSystemContext('test:carried-block', () =>
    sql('SELECT TOP 1 Id, SeatId FROM dbo.SeatBlock WHERE TenantId = :t ORDER BY Id', { t: A.id }),
  );
  const copy = () =>
    withTransaction(ctx, () =>
      getModels().SeatBlock.create({
        TenantId: A.id,
        ScreenId: screens[0].id,
        SeatId: row.SeatId,
        Reason: 'HOUSE',
        FromUtc: new Date(),
        CarriedFromId: row.Id,
      }),
    );
  await copy();
  await expect(copy()).rejects.toMatchObject({ name: 'SequelizeUniqueConstraintError' });
});
