'use strict';
// Shows (docs/backoffice.md → Scheduling) through the real app over the fake DB: times, film and screen
// choices, overlap, prices and channels, permissions, cinema scope. Against SQL Server: shows.int.test.js.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({
    Show: {},
    ShowPrice: {},
    PriceHistory: {},
    ShowSalesChannel: {},
    Screen: {},
    ScreenFormat: {},
    Cinema: {},
    Movie: {},
    MovieLanguage: {},
    MovieVideoFormat: {},
    MovieSoundFormat: {},
    MovieSalesChannel: {},
    MovieCinemaSetting: {},
    CensorRating: {},
    SeatCategory: {},
    SalesChannel: {},
  }),
);
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { addDays } = require('@cbp/common/time');
const { LOCK_SCREENS_SQL } = require('../src/services/screenLock');
const { CINEMA_CLOCK_SQL } = require('../src/services/cinemaClock');
const {
  makeApp,
  bearer,
  refused,
  overridePrincipal,
  withPrincipal,
  ADMIN_A,
  ADMIN_B,
  BOX_A,
  SITE_A,
} = require('./helpers');

const BASE = '/api/admin/shows';
const M = db.__models;
const as = (p, req) => req.set('Authorization', bearer(p));
const seed = (r) => ({ TenantId: 10, IsActive: true, RowVersion: Buffer.alloc(8, 7), ...r });
const DAY = addDays(new Date().toISOString().slice(0, 10), 10);
/** 10:00 UTC is 15:30 in India. */
const utc = (day, time) => new Date(`${day}T${time}:00.000Z`).toISOString();

const body = (extra = {}) => ({
  screenId: 1,
  movieId: 1,
  languageId: 1,
  movieFormatId: 1,
  businessDate: DAY,
  time: '15:30',
  ...extra,
});
const create = (extra, p = ADMIN_A) => as(p, request(app).post(BASE)).send(body(extra));
const save = (id, extra, p = ADMIN_A) => as(p, request(app).put(`${BASE}/${id}`)).send(body(extra));
const made = async (extra) => {
  const res = await create(extra);
  expect([res.status, res.body]).toEqual([201, expect.anything()]);
  return res.body;
};
const paths = (res) => refused(res, 400).details.map((d) => d.path);

let app;
let zone;
beforeAll(() => {
  app = makeApp();
});
beforeEach(() => {
  for (const m of Object.values(M)) m.rows.length = 0;
  audit.mockClear();
  zone = { IanaName: 'Asia/Kolkata', BusinessDayStartHour: 6 };
  db.__setSql((sql) => {
    if (sql === LOCK_SCREENS_SQL) return [{ locked: 0 }];
    if (sql === CINEMA_CLOCK_SQL) return [zone];
    throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
  });
  M.Cinema.rows.push(
    seed({ Id: 100, DefaultTrailerMinutes: 0, DefaultBookingClosesMinutes: -10 }),
    seed({ Id: 200, DefaultTrailerMinutes: 0, DefaultBookingClosesMinutes: -10 }),
  );
  M.Screen.rows.push(
    seed({ Id: 1, CinemaId: 100, Name: 'Screen 1', CleaningMinutes: 15 }),
    seed({ Id: 2, CinemaId: 100, Name: 'Screen 2', CleaningMinutes: 20 }),
    seed({ Id: 3, CinemaId: 200, Name: 'Elsewhere', CleaningMinutes: 10 }),
    seed({ Id: 4, CinemaId: 100, Name: 'Closed', CleaningMinutes: 10, IsActive: false }),
  );
  const film = (Id, Title, extra) =>
    seed({
      Id,
      Title,
      DurationMinutes: 120,
      IntervalMinutes: 10,
      EndCreditMinutes: 5,
      CensorRatingId: 1,
      ReleaseDate: '2026-01-01',
      ...extra,
    });
  M.Movie.rows.push(
    film(1, 'First'),
    film(2, 'Second', { DurationMinutes: 90, IntervalMinutes: 0, EndCreditMinutes: null }),
    film(3, 'Later', { ReleaseDate: addDays(DAY, 5) }),
    film(4, 'Retired', { IsActive: false }),
    film(5, 'Short', { DurationMinutes: 60 }),
  );
  for (const MovieId of [1, 2, 3, 5]) {
    M.MovieLanguage.rows.push({ Id: MovieId, TenantId: 10, MovieId, LanguageId: 1 });
    M.MovieVideoFormat.rows.push({ Id: MovieId, TenantId: 10, MovieId, MovieFormatId: 1 });
  }
  M.MovieVideoFormat.rows.push({ Id: 9, TenantId: 10, MovieId: 1, MovieFormatId: 2 });
  M.MovieSoundFormat.rows.push({ Id: 1, TenantId: 10, MovieId: 1, SoundFormatId: 1 });
  for (const ScreenId of [1, 2, 3])
    M.ScreenFormat.rows.push({ Id: ScreenId, TenantId: 10, ScreenId, MovieFormatId: 1 });
  M.CensorRating.rows.push({ Id: 1, IsActive: true }, { Id: 2, IsActive: true }, { Id: 3, IsActive: false });
  M.SeatCategory.rows.push(seed({ Id: 1 }), seed({ Id: 2 }), seed({ Id: 3, IsActive: false }));
  const channel = (Id, Name, extra) =>
    seed({
      Id,
      Name,
      Code: Name.toUpperCase(),
      ChannelType: 'ONLINE',
      AllowedModules: '["TICKETING"]',
      ...extra,
    });
  M.SalesChannel.rows.push(
    channel(1, 'Web'),
    channel(2, 'Snacks', { AllowedModules: '["FNB"]' }),
    channel(3, 'Partner'),
    channel(4, 'Old', { IsActive: false }),
  );
  M.MovieSalesChannel.rows.push({ Id: 1, TenantId: 10, MovieId: 1, SalesChannelId: 3, IsAllowed: false });
});

describe('adding a show', () => {
  test('a draft with everything worked out by the server', async () => {
    const show = await made();
    expect(show).toMatchObject({
      status: 'DRAFT',
      cinemaId: 100,
      screenName: 'Screen 1',
      movieTitle: 'First',
      businessDate: DAY,
      time: '15:30',
      startsAtUtc: utc(DAY, '10:00'),
      // 120 minutes and the interval; the credits are part of the film (D97)
      endsAtUtc: utc(DAY, '12:10'),
      durationMinutes: 120,
      intervalMinutes: 10,
      endCreditMinutes: 5,
      trailerMinutes: 0,
      cleaningMinutes: 15,
      censorRatingId: 1,
      soundFormatId: null,
      screenLayoutId: null,
      bookingOpensAtUtc: null,
      bookingClosesMinutes: -10,
      isSpecialShow: false,
      isPaidPreview: false,
      remarks: null,
      prices: [],
    });
    // D109: a new show opens every channel its film may be sold on; the food and the inactive one aren't offered.
    expect(show.salesChannels.map((c) => [c.salesChannelId, c.isAvailable, c.isOpen])).toEqual([
      [3, false, false],
      [1, true, true],
    ]);
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'SHOW_CREATED', entityId: show.id }),
    );
    const read = await as(ADMIN_A, request(app).get(`${BASE}/${show.id}`));
    expect(read.body).toEqual(show);
  });

  test("the cinema's own interval comes before the film's, and what is typed before both", async () => {
    M.MovieCinemaSetting.rows.push({ Id: 1, TenantId: 10, MovieId: 1, CinemaId: 100, IntervalMinutes: 20 });
    expect((await made()).intervalMinutes).toBe(20);
    const typed = await made({
      screenId: 2,
      intervalMinutes: 0,
      endCreditMinutes: null,
      trailerMinutes: 12,
      censorRatingId: 2,
      soundFormatId: 1,
      remarks: ' for the premiere ',
      isSpecialShow: true,
      bookingOpensAtUtc: utc(addDays(DAY, -1), '05:00'),
    });
    expect(typed).toMatchObject({
      intervalMinutes: 0,
      endCreditMinutes: null,
      trailerMinutes: 12,
      endsAtUtc: utc(DAY, '12:12'),
      cleaningMinutes: 20,
      censorRatingId: 2,
      soundFormatId: 1,
      remarks: 'for the premiere',
      isSpecialShow: true,
      bookingOpensAtUtc: utc(addDays(DAY, -1), '05:00'),
    });
  });

  test("the cinema's usual trailers and ads, unless the show says otherwise; a saved show keeps its own", async () => {
    M.Cinema.rows[0].DefaultTrailerMinutes = 15;
    const show = await made();
    expect(show).toMatchObject({ trailerMinutes: 15, endsAtUtc: utc(DAY, '12:25') });
    M.Cinema.rows[0].DefaultTrailerMinutes = 20;
    const saved = await save(show.id, { rowVersion: show.rowVersion, remarks: 'x' });
    expect([saved.status, saved.body.trailerMinutes]).toEqual([200, 15]);
    expect((await made({ screenId: 2, trailerMinutes: 0 })).trailerMinutes).toBe(0);
  });

  test('online booking closes when the cinema says, before or after the start, unless the show says otherwise', async () => {
    M.Cinema.rows[0].DefaultBookingClosesMinutes = 120;
    const show = await made();
    expect(show.bookingClosesMinutes).toBe(120);
    M.Cinema.rows[0].DefaultBookingClosesMinutes = -60;
    const saved = await save(show.id, { rowVersion: show.rowVersion });
    expect([saved.status, saved.body.bookingClosesMinutes]).toEqual([200, 120]);
    expect((await made({ screenId: 2, bookingClosesMinutes: -120 })).bookingClosesMinutes).toBe(-120);
    // It opens before the start, also when it closes after it.
    const opens = { bookingOpensAtUtc: `${DAY}T10:00:00Z`, bookingClosesMinutes: 120 };
    expect(paths(await create({ screenId: 3, ...opens }))).toContain('body.bookingOpensAtUtc');
    expect(paths(await create({ bookingClosesMinutes: 1441 }))).toEqual(['body.bookingClosesMinutes']);
  });

  test("a time before the cinema's day start is early the next calendar day", async () => {
    const show = await made({ time: '00:30' });
    expect(show).toMatchObject({ businessDate: DAY, time: '00:30', startsAtUtc: utc(DAY, '19:00') });
  });

  test('a clock time the zone skips is refused', async () => {
    zone = { IanaName: 'Europe/London', BusinessDayStartHour: 0 };
    // The last Sunday of March, one or two years from now.
    const year = new Date().getUTCFullYear() + 1;
    const last = new Date(Date.UTC(year, 2, 31));
    last.setUTCDate(31 - last.getUTCDay());
    const res = await create({ businessDate: last.toISOString().slice(0, 10), time: '01:30' });
    expect(refused(res, 400).details).toMatchObject([{ path: 'body.time', type: 'time.skipped' }]);
  });

  test.each([
    ['a start that has passed', { businessDate: addDays(DAY, -20) }, ['body.time']],
    ['more than two years ahead', { businessDate: addDays(DAY, 800) }, ['body.businessDate']],
    ['before the release', { movieId: 3 }, ['body.businessDate']],
    ['an inactive film', { movieId: 4 }, ['body.movieId']],
    ['an unknown film', { movieId: 99 }, ['body.movieId']],
    ['an inactive screen', { screenId: 4 }, ['body.screenId']],
    ['an unknown screen', { screenId: 99 }, ['body.screenId']],
    ["a language that isn't the film's", { languageId: 2 }, ['body.languageId']],
    ["a format that isn't the film's", { movieFormatId: 3 }, ['body.movieFormatId']],
    ["a format the screen can't show", { movieFormatId: 2 }, ['body.movieFormatId']],
    ["a sound that isn't the film's", { soundFormatId: 2 }, ['body.soundFormatId']],
    ['an inactive rating', { censorRatingId: 3 }, ['body.censorRatingId']],
    [
      'credits and an interval as long as the film',
      { movieId: 5, endCreditMinutes: 60, intervalMinutes: 60 },
      ['body.intervalMinutes', 'body.endCreditMinutes'],
    ],
    [
      'sales that open after the start',
      { bookingOpensAtUtc: `${DAY}T10:00:00Z` },
      ['body.bookingOpensAtUtc'],
    ],
    [
      'sales that open only when they close',
      { bookingOpensAtUtc: `${DAY}T07:00:00Z`, bookingClosesMinutes: -1440 },
      ['body.bookingOpensAtUtc'],
    ],
    [
      'two things at once',
      { languageId: 2, bookingOpensAtUtc: `${DAY}T10:00:00Z` },
      ['body.languageId', 'body.bookingOpensAtUtc'],
    ],
    ['a time that is not a time', { time: '24:00' }, ['body.time']],
    [
      'a price in rupees and paise',
      { prices: [{ seatCategoryId: 1, pricePaise: 10.5 }] },
      ['body.prices.0.pricePaise'],
    ],
    [
      'an inactive seat category',
      {
        prices: [
          { seatCategoryId: 1, pricePaise: 1 },
          { seatCategoryId: 3, pricePaise: 1 },
        ],
      },
      ['body.prices.1.seatCategoryId'],
    ],
    [
      "a channel the film isn't allowed on, one for food and one unknown",
      { salesChannels: [3, 2, 99].map((salesChannelId) => ({ salesChannelId, isOpen: true })) },
      [0, 1, 2].map((i) => `body.salesChannels.${i}.salesChannelId`),
    ],
  ])('refused: %s', async (_, extra, expected) => {
    expect(paths(await create(extra))).toEqual(expected);
    expect(M.Show.rows).toHaveLength(0);
  });

  test('a screen in an inactive cinema is refused', async () => {
    M.Cinema.rows[0].IsActive = false;
    expect(paths(await create())).toEqual(['body.screenId']);
  });

  test('a paid preview may come before the release', async () => {
    expect((await made({ movieId: 3, isPaidPreview: true })).isPaidPreview).toBe(true);
  });
});

describe('one screen, one show at a time (D91)', () => {
  test('cleaning counts on both sides, business dates do not, cancelled shows and other screens are free', async () => {
    const first = await made(); // 10:00–12:10 UTC, cleaning to 12:25 = 17:55 in India
    const clash = refused(await create({ time: '17:54' }), 409);
    expect(clash.code).toBe('SHOW_OVERLAP');
    expect(clash.details.shows).toEqual([
      {
        id: first.id,
        movieTitle: 'First',
        startsAtUtc: first.startsAtUtc,
        endsAtUtc: first.endsAtUtc,
        cleaningMinutes: 15,
      },
    ]);
    // Film 2 is 90 minutes: from 13:46 it needs the screen until 15:31 with its own cleaning.
    expect(refused(await create({ movieId: 2, time: '13:46' }), 409).code).toBe('SHOW_OVERLAP');
    await made({ movieId: 2, time: '13:45' });
    await made({ time: '17:55' });
    await made({ screenId: 2 });
    M.Show.rows[0].Status = 'CANCELLED';
    await made();
  });

  test('two shows of different business dates still clash', async () => {
    await made({ time: '05:00' }); // early the next day, over at 07:10
    const next = await create({ businessDate: addDays(DAY, 1), time: '06:15' });
    expect(refused(next, 409).code).toBe('SHOW_OVERLAP');
  });
});

describe('changing a show', () => {
  test('it may stay where it is; the old version is refused; the film times stay as they were saved', async () => {
    const show = await made({ intervalMinutes: 25, censorRatingId: 2 });
    M.Movie.rows[0].DurationMinutes = 200;
    M.Movie.rows[0].IntervalMinutes = 1;
    M.Screen.rows[0].CleaningMinutes = 60;
    const res = await save(show.id, { rowVersion: show.rowVersion, trailerMinutes: 5 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      durationMinutes: 120,
      intervalMinutes: 25,
      endCreditMinutes: 5,
      censorRatingId: 2,
      cleaningMinutes: 15,
      endsAtUtc: utc(DAY, '12:30'),
    });
    expect(refused(await save(show.id, { rowVersion: show.rowVersion }), 409).code).toBe('STALE_WRITE');
    expect(audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'SHOW_UPDATED',
        before: expect.objectContaining({ trailerMinutes: 0 }),
        after: expect.objectContaining({ trailerMinutes: 5 }),
      }),
    );
  });

  test('another film and screen bring their own times; both screens are locked', async () => {
    const show = await made();
    const locked = [];
    db.__setSql((sql, { bind }) => {
      if (sql !== LOCK_SCREENS_SQL) return [zone];
      locked.push(bind.screenIds);
      return [{ locked: 0 }];
    });
    const res = await save(show.id, { rowVersion: show.rowVersion, screenId: 2, movieId: 2 });
    expect(res.body).toMatchObject({
      screenId: 2,
      movieId: 2,
      durationMinutes: 90,
      intervalMinutes: 0,
      endCreditMinutes: null,
      cleaningMinutes: 20,
      endsAtUtc: utc(DAY, '11:30'),
    });
    expect(locked).toEqual(['[1,2]']);
  });

  test('it stays in its cinema (D111)', async () => {
    const show = await made();
    const res = await save(show.id, { rowVersion: show.rowVersion, screenId: 3 });
    expect(refused(res, 400).details).toMatchObject([{ path: 'body.screenId', type: 'any.immutable' }]);
    expect(M.Show.rows[0].CinemaId).toBe(100);
  });

  test('a draft whose start has passed can still get a remark, but not another time in the past', async () => {
    const show = await made();
    const past = addDays(DAY, -12);
    Object.assign(M.Show.rows[0], {
      BusinessDate: past,
      StartsAtUtc: new Date(utc(past, '10:00')),
      EndsAtUtc: new Date(utc(past, '12:10')),
    });
    const kept = await save(show.id, { rowVersion: show.rowVersion, businessDate: past, remarks: 'late' });
    expect(kept.body).toMatchObject({ remarks: 'late', businessDate: past });
    const moved = await save(show.id, {
      rowVersion: kept.body.rowVersion,
      businessDate: past,
      time: '16:00',
    });
    expect(paths(moved)).toEqual(['body.time']);
  });

  test('a rating retired since may stay on the show, but not come back to another film', async () => {
    const show = await made({ censorRatingId: 2 });
    M.CensorRating.rows[1].IsActive = false;
    const kept = await save(show.id, { rowVersion: show.rowVersion, censorRatingId: 2 });
    expect(kept.status).toBe(200);
    const film = await save(show.id, { rowVersion: kept.body.rowVersion, censorRatingId: 2, movieId: 2 });
    expect(paths(film)).toEqual(['body.censorRatingId']);
  });

  test('a save chosen as deadlock victim runs again', async () => {
    let first = true;
    db.__setSql((sql) => {
      if (sql !== LOCK_SCREENS_SQL) return [zone];
      if (first) {
        first = false;
        throw Object.assign(new Error('deadlock victim'), { number: 1205 });
      }
      return [{ locked: 0 }];
    });
    await made();
    expect(M.Show.rows).toHaveLength(1);
  });

  test.each(['OPEN', 'CLOSED', 'CANCELLED'])('a show that is %s is refused', async (Status) => {
    const show = await made();
    M.Show.rows[0].Status = Status;
    expect(refused(await save(show.id, { rowVersion: show.rowVersion }), 409).details).toEqual({
      reason: 'NOT_DRAFT',
    });
  });

  test('channels: omitted keeps them; an open one may stay after the film loses it, unless the film changes', async () => {
    const show = await made({ salesChannels: [{ salesChannelId: 1, isOpen: true }] });
    M.MovieSalesChannel.rows.push({ Id: 2, TenantId: 10, MovieId: 1, SalesChannelId: 1, IsAllowed: false });
    const kept = await save(show.id, { rowVersion: show.rowVersion });
    expect(kept.body.salesChannels.find((c) => c.salesChannelId === 1)).toMatchObject({
      isAvailable: false,
      isOpen: true,
    });
    M.MovieSalesChannel.rows.push({ Id: 3, TenantId: 10, MovieId: 2, SalesChannelId: 1, IsAllowed: false });
    const film = await save(show.id, { rowVersion: kept.body.rowVersion, movieId: 2 });
    expect(paths(film)).toEqual(['body.salesChannels']);
    const closed = await save(show.id, {
      rowVersion: kept.body.rowVersion,
      movieId: 2,
      salesChannels: [{ salesChannelId: 1, isOpen: false }],
    });
    expect(closed.status).toBe(200);
  });
});

describe('prices', () => {
  const PRICES = [
    { seatCategoryId: 1, pricePaise: 25000, price3dPaise: 30000 },
    { seatCategoryId: 2, pricePaise: null, price3dPaise: null },
  ];

  test('only a change writes a price and its history; omitted leaves them, a missing one is cleared', async () => {
    const show = await made({ prices: PRICES });
    expect(show.prices).toEqual([PRICES[0]]);
    expect(M.PriceHistory.rows).toHaveLength(1);
    const kept = (await save(show.id, { rowVersion: show.rowVersion })).body;
    const same = (await save(show.id, { rowVersion: kept.rowVersion, prices: PRICES })).body;
    expect(same.prices).toEqual([PRICES[0]]);
    expect(M.PriceHistory.rows).toHaveLength(1);
    const cleared = await save(show.id, {
      rowVersion: same.rowVersion,
      prices: [{ seatCategoryId: 2, pricePaise: 0 }],
    });
    expect(cleared.body.prices).toEqual([{ seatCategoryId: 2, pricePaise: 0, price3dPaise: null }]);

    const first = await as(ADMIN_A, request(app).get(`${BASE}/${show.id}/price-history?pageSize=2`));
    expect(first.body.items).toMatchObject([
      { seatCategoryId: 2, oldPricePaise: null, newPricePaise: 0, source: 'MANUAL', changedByUserId: 1 },
      { seatCategoryId: 1, oldPricePaise: 25000, newPricePaise: null, oldPrice3dPaise: 30000 },
    ]);
    const rest = await as(ADMIN_A, request(app).get(`${BASE}/${show.id}/price-history`)).query({
      pageSize: 2,
      cursor: first.body.nextCursor,
    });
    expect(rest.body.items).toMatchObject([{ seatCategoryId: 1, oldPricePaise: null, newPricePaise: 25000 }]);
    expect(rest.body.nextCursor).toBeNull();
  });

  test('Pricing:create is enough for a first price; changing or emptying one needs edit', async () => {
    const all = ['create', 'delete', 'edit', 'read'];
    await withPrincipal(
      ADMIN_A,
      { permissions: { Schedules: all, Pricing: ['create', 'read'] } },
      async () => {
        const res = await create({ prices: [PRICES[0]] });
        expect(res.status).toBe(201);
        const show = res.body;
        const put = (prices) => save(show.id, { rowVersion: show.rowVersion, prices });
        refused(await put([{ ...PRICES[0], pricePaise: 1 }]), 403);
        refused(await put([]), 403);
        const more = [...show.prices, { seatCategoryId: 2, pricePaise: 100, price3dPaise: null }];
        expect((await put(more)).status).toBe(200);
      },
    );
  });

  test('changing one needs Pricing:edit as well; sending the same prices does not (D105)', async () => {
    const show = await made({ prices: PRICES });
    const all = ['create', 'delete', 'edit', 'read'];
    await withPrincipal(ADMIN_A, { permissions: { Schedules: all, Pricing: ['read'] } }, async () => {
      expect(refused(await create({ screenId: 2, prices: PRICES }), 403).code).toBe('FORBIDDEN');
      const same = await save(show.id, { rowVersion: show.rowVersion, prices: PRICES });
      expect(same.status).toBe(200);
      const changed = [{ ...PRICES[0], pricePaise: 1 }];
      refused(await save(show.id, { rowVersion: same.body.rowVersion, prices: changed }), 403);
    });
    await withPrincipal(ADMIN_A, { permissions: { Schedules: all } }, async () => {
      expect((await create({ screenId: 2 })).status).toBe(201);
      refused(await as(ADMIN_A, request(app).get(`${BASE}/${show.id}/price-history`)), 403);
    });
  });
});

describe('the schedule', () => {
  const list = (query, p = ADMIN_A) =>
    as(p, request(app).get(BASE)).query({ cinemaId: 100, fromDate: DAY, toDate: DAY, ...query });

  test('a cinema and its dates, by start time, filtered; the same number of queries for any page size', async () => {
    await made({ time: '20:00' });
    await made({ movieId: 2, time: '10:00' });
    await made({ screenId: 2, businessDate: addDays(DAY, 1) });
    await made({ screenId: 3 });
    const day = await list();
    expect(day.body.total).toBe(2);
    expect(day.body.items.map((s) => [s.time, s.movieTitle, s.screenName])).toEqual([
      ['10:00', 'Second', 'Screen 1'],
      ['20:00', 'First', 'Screen 1'],
    ]);
    expect((await list({ toDate: addDays(DAY, 31) })).body.total).toBe(3);
    expect((await list({ movieId: 2 })).body.total).toBe(1);
    expect((await list({ screenId: 2 })).body.total).toBe(0);
    expect((await list({ status: 'OPEN' })).body.total).toBe(0);
    const count = async (pageSize) => {
      const before = db.__calls.n;
      await list({ pageSize });
      return db.__calls.n - before;
    };
    expect(await count(100)).toBe(await count(1));
  });

  test('an empty day asks for no screen or film names', async () => {
    await made();
    const tables = async (query) => {
      const before = db.__log.length;
      expect((await list(query)).status).toBe(200);
      return db.__log.slice(before).map((l) => l.model);
    };
    expect(await tables()).toEqual(expect.arrayContaining(['Screen', 'Movie']));
    const empty = await tables({ status: 'OPEN' });
    expect(empty).not.toContain('Screen');
    expect(empty).not.toContain('Movie');
  });

  test('the range must make sense', async () => {
    expect(paths(await list({ toDate: addDays(DAY, -1) }))).toEqual(['query.toDate']);
    expect(paths(await list({ toDate: addDays(DAY, 32) }))).toEqual(['query.toDate']);
    expect(paths(await list({ cinemaId: undefined }))).toEqual(['query.cinemaId']);
  });

  test("cinema scope: another cinema's screen in a body is unknown, its shows and schedule are 404", async () => {
    const other = await made({ screenId: 3 });
    const mine = await made();
    const restore = overridePrincipal(SITE_A, {
      permissions: { Schedules: ['create', 'edit', 'read'], Pricing: ['read'] },
    });
    try {
      expect(paths(await create({ screenId: 3 }, SITE_A))).toEqual(['body.screenId']);
      const moved = await save(mine.id, { rowVersion: mine.rowVersion, screenId: 3 }, SITE_A);
      expect(paths(moved)).toEqual(['body.screenId']);
      refused(await save(other.id, { rowVersion: other.rowVersion }, SITE_A), 404);
      refused(await as(SITE_A, request(app).get(`${BASE}/${other.id}`)), 404);
      refused(await as(SITE_A, request(app).get(`${BASE}/${other.id}/price-history`)), 404);
      refused(await list({ cinemaId: 200 }, SITE_A), 404);
      expect((await list({}, SITE_A)).body.total).toBe(1);
    } finally {
      restore();
    }
  });

  test('without the permission 403; another company 404', async () => {
    const show = await made();
    refused(await list({}, BOX_A), 403);
    refused(await create({}, BOX_A), 403);
    refused(await as(ADMIN_B, request(app).get(`${BASE}/${show.id}`)), 404);
    refused(await save(show.id, { rowVersion: show.rowVersion }, ADMIN_B), 404);
    expect(paths(await create({}, ADMIN_B))).toEqual(['body.screenId']);
  });
});
