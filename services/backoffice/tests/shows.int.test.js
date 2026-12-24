'use strict';
// The show tables and the screen lock against real SQL Server (RLS on): what the database itself refuses,
// and that everything touching one screen goes one after the other (D90, D91, D97).
const request = require('supertest');
const { closeDb, withTransaction, withSystemContext, getModels, withTenant } = require('@cbp/db');
const { setup, sql, showableFilm } = require('./intSetup');
const { migratorSequelize } = require('../../../scripts/integration/migrator');
const { takeSeats } = require('../../../scripts/integration/fixtures');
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

  describe('holds and bookings', () => {
    /** An opened show with every seat free. */
    async function selling() {
      const show = await createShow(opened());
      await withTransaction(ctx, () =>
        sql(
          `INSERT INTO dbo.ShowSeat (ShowId, SeatId, TenantId, SeatCategoryId, Status, BlockedOnline, BlockedPos)
           SELECT :show, Id, TenantId, SeatCategoryId, 'AVAILABLE', 0, 0 FROM dbo.Seat WHERE TenantId = :t AND ScreenLayoutId = :layout`,
          { t: A.id, show: show.Id, layout: layout.id },
        ),
      );
      return show;
    }
    const take = (show, seats, extra) =>
      takeSeats(ctx, { showId: show.Id, seatIds: seats.map((s) => s.id), ...extra });
    const change = (model, id, values) =>
      withTransaction(ctx, () => getModels()[model].update(values, { where: withTenant(ctx, { Id: id }) }));
    const copyOf = async (model, where, extra) => {
      const row = await withTransaction(ctx, () =>
        getModels()[model].findOne({ where: withTenant(ctx, where), raw: true }),
      );
      return withTransaction(ctx, () => {
        const rest = { ...row };
        delete rest.Id;
        delete rest.PublicId;
        return getModels()[model].create({ ...rest, ...extra });
      });
    };

    test('a seat has one confirmed booking per show; a cancelled one makes room', async () => {
      const show = await selling();
      const [seat] = layout.seats;
      const { bookingId } = await take(show, [seat], { booked: true });
      const again = { ShowId: show.Id, SeatId: seat.id };
      const other = await copyOf('SeatHold', { ShowId: show.Id }, { SeatCount: 1 });
      const second = await copyOf(
        'Booking',
        { Id: bookingId },
        { HoldId: other.Id, BookingCode: '0123456789' },
      );
      await expect(copyOf('BookingSeat', again, { BookingId: second.Id })).rejects.toThrow();
      await change('Booking', bookingId, { Status: 'CANCELLED', CancelledAtUtc: new Date() });
      await withTransaction(ctx, () =>
        getModels().BookingSeat.update(
          { Status: 'CANCELLED' },
          { where: withTenant(ctx, { BookingId: bookingId }) },
        ),
      );
      await copyOf('BookingSeat', again, { BookingId: second.Id, Status: 'CONFIRMED' });
      // One hold makes one booking.
      await expect(copyOf('Booking', { Id: bookingId }, { BookingCode: '9876543210' })).rejects.toThrow();
    });

    test('a seat points at a hold and a booking of its own show only', async () => {
      const [one, two] = [await selling(), await selling()];
      const [seat, free] = layout.seats;
      const { holdId } = await take(one, [seat]);
      const { bookingId } = await take(one, [free], { booked: true });
      const point = (values) =>
        withTransaction(ctx, () =>
          getModels().ShowSeat.update(values, {
            where: withTenant(ctx, { ShowId: two.Id, SeatId: seat.id }),
          }),
        );
      await expect(point({ Status: 'HELD', HoldId: holdId, HoldExpiresAtUtc: new Date() })).rejects.toThrow(
        'FK_ShowSeat_SeatHold',
      );
      await expect(point({ Status: 'BOOKED', BookingId: bookingId })).rejects.toThrow('FK_ShowSeat_Booking');
    });

    test('a guest has one active hold per show, one owner, and an end time only when ended', async () => {
      const show = await selling();
      const { holdId } = await take(show, [layout.seats[0]]);
      await expect(copyOf('SeatHold', { Id: holdId }, {})).rejects.toThrow();
      await copyOf('SeatHold', { Id: holdId }, { Status: 'EXPIRED', EndedAtUtc: new Date() });
      await expect(change('SeatHold', holdId, { GuestSessionId: null })).rejects.toThrow('CK_SeatHold_Owner');
      await expect(change('SeatHold', holdId, { Side: 'POS' })).rejects.toThrow('CK_SeatHold_Owner');
      await expect(change('SeatHold', holdId, { Status: 'RELEASED' })).rejects.toThrow('CK_SeatHold_Ended');
      await expect(change('SeatHold', holdId, { TotalPaise: 0 })).rejects.toThrow('CK_SeatHold_Totals');
    });

    test('the parts of a price add up, and the customer pays the price less the rebate', async () => {
      const show = await selling();
      const { holdId } = await take(show, [layout.seats[0]]);
      const amounts = (values) =>
        withTransaction(ctx, () =>
          getModels().SeatHoldSeat.update(values, { where: withTenant(ctx, { HoldId: holdId }) }),
        );
      await expect(amounts({ CgstPaise: 1 })).rejects.toThrow('CK_SeatHoldSeat_Parts');
      await expect(amounts({ TaxableBasePaise: 10001 })).rejects.toThrow('CK_SeatHoldSeat_Parts');
      await expect(amounts({ RebatePaise: 100 })).rejects.toThrow('CK_SeatHoldSeat_Payable');
      // The rounding is already inside the net price and isn't added again.
      await amounts({
        CgstPaise: 700,
        NetPaise: 9300,
        RoundingPaise: -1,
        RebatePaise: 100,
        PayablePaise: 9900,
      });
    });

    test('another company sees nothing of them, and a booking code has the shape we print', async () => {
      const show = await selling();
      const { bookingId } = await take(show, [layout.seats[0]], { booked: true });
      const seen = await withTransaction({ ...ctx, tenantId: B.id }, () =>
        sql(
          `SELECT (SELECT COUNT(*) FROM dbo.SeatHold) + (SELECT COUNT(*) FROM dbo.SeatHoldSeat) + (SELECT COUNT(*) FROM dbo.Booking)
                + (SELECT COUNT(*) FROM dbo.BookingSeat) + (SELECT COUNT(*) FROM dbo.GuestSession) AS n`,
        ),
      );
      expect(seen).toEqual([{ n: 0 }]);
      for (const BookingCode of ['012345678', '01234567IL', '01234 6789', 'abcdefghjk'])
        await expect(change('Booking', bookingId, { BookingCode })).rejects.toThrow('CK_Booking_BookingCode');
    });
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
    expect(answers.map((r) => r.status)).toEqual([201, 200, 404, 409, 409]);
    // The shows made above still use the screen.
    expect(answers[4].body.error.details).toEqual({ reason: 'IN_USE', usedBy: 'show' });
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

describe('adding and changing shows through the API', () => {
  const S = '/api/admin/shows';
  let film;
  let otherScreen;
  const add = (extra) => as(A.auth, request(app).post(S)).send({ ...film, ...extra });
  const edit = (show, extra) =>
    as(A.auth, request(app).put(`${S}/${show.id}`)).send({ ...film, rowVersion: show.rowVersion, ...extra });
  const read = async (path) => ok(await as(A.auth, request(app).get(`/api/admin${path}`)), 200);
  beforeAll(async () => {
    const own = [];
    for (const n of [7, 8])
      own.push(
        ok(
          await as(A.auth, request(app).post('/api/admin/screens')).send({
            cinemaId,
            code: `S${n}`,
            name: `Screen ${n}`,
            screenType: 'STANDARD',
          }),
        ).id,
      );
    film = await showableFilm(app, A.auth, own, 'API1');
    [, otherScreen] = own;
  });

  test('prices, history and channels are saved with the show and read back', async () => {
    const show = ok(await add({ prices: [{ seatCategoryId: categoryId, pricePaise: 20000 }] }));
    expect(show).toMatchObject({ status: 'DRAFT', time: '10:00', cinemaId, durationMinutes: 120 });
    expect(show.salesChannels.length).toBeGreaterThan(0);
    expect(show.salesChannels.every((c) => c.isOpen === c.isAvailable)).toBe(true);
    const moved = ok(
      await edit(show, {
        screenId: otherScreen,
        prices: [{ seatCategoryId: categoryId, pricePaise: 25000, price3dPaise: 30000 }],
        salesChannels: [],
      }),
      200,
    );
    expect(moved).toMatchObject({
      screenId: otherScreen,
      prices: [{ seatCategoryId: categoryId, pricePaise: 25000, price3dPaise: 30000 }],
    });
    expect(moved.salesChannels.some((c) => c.isOpen)).toBe(false);
    expect(await read(`/shows/${show.id}`)).toEqual(moved);
    const history = await read(`/shows/${show.id}/price-history`);
    expect(history.items.map((h) => [h.oldPricePaise, h.newPricePaise])).toEqual([
      [20000, 25000],
      [null, 20000],
    ]);
  });

  test('of several shows sent at once for one slot exactly one is saved (D91)', async () => {
    const answers = await Promise.all(['14:00', '14:30', '15:00', '15:30'].map((time) => add({ time })));
    expect(answers.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(answers.filter((r) => r.status === 409).map((r) => r.body.error.code)).toEqual(
      Array(3).fill('SHOW_OVERLAP'),
    );
  });

  test('two edits of one show: one wins, the other is stale', async () => {
    const show = ok(await add({ time: '19:00' }));
    const both = await Promise.all([edit(show, { time: '19:05' }), edit(show, { time: '19:10' })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409).body.error.code).toBe('STALE_WRITE');
  });

  test('a future show keeps its film, screen and cinema active and its time zone fixed (D89)', async () => {
    const inUse = { reason: 'IN_USE', usedBy: 'show' };
    for (const path of [`/movies/${film.movieId}`, `/screens/${film.screenId}`]) {
      const { rowVersion } = await read(path);
      const res = await as(A.auth, request(app).post(`/api/admin${path}/deactivate`)).send({ rowVersion });
      expect(ok(res, 409).error.details).toEqual(inUse);
      expect((await read(path)).isActive).toBe(true);
    }
    const [zone] = await sql(
      "SELECT TOP 1 TimeZoneId AS id FROM Master.TimeZone WHERE IsActive = 1 AND TimeZoneCode <> 'Asia/Kolkata' ORDER BY TimeZoneId",
    );
    const cinema = await read(`/cinemas/${cinemaId}`);
    const put = (extra) =>
      as(A.auth, request(app).put(`/api/admin/cinemas/${cinemaId}`)).send({ ...cinema, ...extra });
    expect(ok(await put({ timeZoneId: zone.id }), 409).error.details).toEqual(inUse);
    ok(await put({ name: 'Renamed Cinema' }), 200);
  });

  test('a film deactivated while a show of it is being saved: never both (D40)', async () => {
    const one = await showableFilm(app, A.auth, [film.screenId], 'API2');
    const { rowVersion } = await read(`/movies/${one.movieId}`);
    const [saved, off] = await Promise.all([
      as(A.auth, request(app).post(S)).send({ ...one, time: '07:00' }),
      as(A.auth, request(app).post(`/api/admin/movies/${one.movieId}/deactivate`)).send({ rowVersion }),
    ]);
    expect([
      [201, 409],
      [400, 200],
    ]).toContainEqual([saved.status, off.status]);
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
