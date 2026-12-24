'use strict';
// Copying shows (docs/backoffice.md → Scheduling → Copying) through the real app over the fake DB: which
// copies are made or skipped, what they keep, permissions, scope, limits, the number of queries.
// Against SQL Server: copyShows.int.test.js.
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
const { makeApp, bearer, refused, withPrincipal, ADMIN_A, ADMIN_B, BOX_A, SITE_A } = require('./helpers');

const BASE = '/api/admin/shows';
const M = db.__models;
const seed = (r) => ({ TenantId: 10, IsActive: true, RowVersion: Buffer.alloc(8, 7), ...r });
const DAY = addDays(new Date().toISOString().slice(0, 10), 10);
const NEXT = addDays(DAY, 1);
const at = (day, time) => new Date(`${day}T${time}:00.000Z`);

let app;
let zone;
let locked;
/** A show at 15:30 in India (10:00 UTC), 130 minutes and 15 of cleaning. */
const show = (Id, extra = {}) => {
  const StartsAtUtc = extra.StartsAtUtc || at(DAY, '10:00');
  M.Show.rows.push(
    seed({
      Id,
      CinemaId: 100,
      ScreenId: 1,
      MovieId: 1,
      LanguageId: 1,
      MovieFormatId: 1,
      SoundFormatId: null,
      CensorRatingId: 1,
      BusinessDate: DAY,
      StartsAtUtc,
      EndsAtUtc: new Date(StartsAtUtc.getTime() + 130 * 60000),
      DurationMinutes: 120,
      IntervalMinutes: 10,
      EndCreditMinutes: 5,
      TrailerMinutes: 0,
      CleaningMinutes: 15,
      BookingOpensAtUtc: null,
      BookingClosesMinutesBefore: 10,
      Status: 'DRAFT',
      IsSpecialShow: false,
      IsPaidPreview: false,
      Remarks: null,
      ...extra,
    }),
  );
};
const post = (path, body, p = ADMIN_A) =>
  request(app).post(`${BASE}${path}`).set('Authorization', bearer(p)).send(body);
const copied = async (path, body, p) => {
  const res = await post(path, body, p);
  expect([res.status, res.body]).toEqual([201, { items: expect.any(Array) }]);
  return res.body.items;
};
const paths = (res) => refused(res, 400).details.map((d) => d.path);
const row = (id) => M.Show.rows.find((r) => r.Id === id);

beforeAll(() => {
  app = makeApp();
});
beforeEach(() => {
  for (const m of Object.values(M)) m.rows.length = 0;
  audit.mockClear();
  locked = [];
  zone = { IanaName: 'Asia/Kolkata', BusinessDayStartHour: 6 };
  db.__setSql((sql, { replacements }) => {
    if (sql === CINEMA_CLOCK_SQL) return [zone];
    if (sql !== LOCK_SCREENS_SQL) throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
    locked.push(replacements.screenIds);
    return [{ locked: 0 }];
  });
  M.Cinema.rows.push(seed({ Id: 100 }), seed({ Id: 200 }));
  for (const [Id, CinemaId, extra] of [
    [1, 100],
    [2, 100, { CleaningMinutes: 20 }],
    [3, 200],
    [4, 100, { IsActive: false }],
  ])
    M.Screen.rows.push(seed({ Id, CinemaId, Name: `Screen ${Id}`, CleaningMinutes: 15, ...extra }));
  M.Movie.rows.push(
    seed({
      Id: 1,
      Title: 'First',
      DurationMinutes: 120,
      IntervalMinutes: 30,
      EndCreditMinutes: 0,
      CensorRatingId: 1,
      ReleaseDate: '2026-01-01',
    }),
  );
  M.MovieLanguage.rows.push({ Id: 1, TenantId: 10, MovieId: 1, LanguageId: 1 });
  M.MovieVideoFormat.rows.push({ Id: 1, TenantId: 10, MovieId: 1, MovieFormatId: 1 });
  for (const ScreenId of [1, 2, 3])
    M.ScreenFormat.rows.push({ Id: ScreenId, TenantId: 10, ScreenId, MovieFormatId: 1 });
  M.CensorRating.rows.push({ Id: 1, IsActive: true }, { Id: 2, IsActive: true });
  M.SeatCategory.rows.push(seed({ Id: 1 }), seed({ Id: 2, IsActive: false }));
  for (const Id of [1, 2, 3, 4])
    M.SalesChannel.rows.push(
      seed({ Id, Name: `C${Id}`, Code: `C${Id}`, ChannelType: 'ONLINE', AllowedModules: '["TICKETING"]' }),
    );
});

describe('copying some shows', () => {
  test('a copy is a draft that keeps what was set on the show, with its prices and channels', async () => {
    show(1, {
      Status: 'OPEN',
      ScreenLayoutId: 9,
      OpenedAtUtc: new Date(),
      IntervalMinutes: 20,
      EndCreditMinutes: null,
      TrailerMinutes: 7,
      CensorRatingId: 2,
      BookingOpensAtUtc: at(addDays(DAY, -2), '09:00'),
      BookingClosesMinutesBefore: 25,
      IsSpecialShow: true,
      Remarks: 'for the club',
    });
    const price = (SeatCategoryId) => ({ TenantId: 10, ShowId: 1, SeatCategoryId, PricePaise: 25000 });
    M.ShowPrice.rows.push({ Id: 1, ...price(1), Price3dPaise: 30000 }, { Id: 2, ...price(2) });
    const channel = (Id, IsOpen) => ({ Id, TenantId: 10, ShowId: 1, SalesChannelId: Id, IsOpen });
    M.ShowSalesChannel.rows.push(channel(1, true), channel(2, false), channel(3, true), channel(4, true));
    M.SalesChannel.rows[2].IsActive = false;
    M.MovieSalesChannel.rows.push({ Id: 1, TenantId: 10, MovieId: 1, SalesChannelId: 4, IsAllowed: false });

    // Copying prices decides nothing new, so Pricing:edit isn't needed (D105).
    const [item] = await withPrincipal(ADMIN_A, { permissions: { Schedules: ['create'] } }, () =>
      copied('/copy', { showIds: [1], dates: [NEXT], screenIds: [2] }),
    );
    expect(item).toEqual({
      sourceShowId: 1,
      businessDate: NEXT,
      screenId: 2,
      time: '15:30',
      id: expect.any(Number),
      error: null,
    });
    expect(row(item.id)).toMatchObject({
      Status: 'DRAFT',
      ScreenId: 2,
      BusinessDate: NEXT,
      StartsAtUtc: at(NEXT, '10:00'),
      EndsAtUtc: at(NEXT, '12:27'),
      IntervalMinutes: 20,
      EndCreditMinutes: null,
      TrailerMinutes: 7,
      CleaningMinutes: 20,
      CensorRatingId: 2,
      BookingOpensAtUtc: at(addDays(DAY, -1), '09:00'),
      BookingClosesMinutesBefore: 25,
      IsSpecialShow: true,
      Remarks: 'for the club',
    });
    expect(row(item.id).ScreenLayoutId).toBeUndefined();
    // The inactive category is left out; the retired channel and the one the film lost are not opened.
    const mine = (model) => M[model].rows.filter((r) => r.ShowId === item.id);
    expect(mine('ShowPrice')).toMatchObject([{ SeatCategoryId: 1, PricePaise: 25000, Price3dPaise: 30000 }]);
    expect(mine('PriceHistory')).toMatchObject([
      { SeatCategoryId: 1, OldPricePaise: null, NewPricePaise: 25000, Source: 'COPY', ChangedByUserId: 1 },
    ]);
    expect(mine('ShowSalesChannel').map((r) => [r.SalesChannelId, r.IsOpen])).toEqual([
      [1, true],
      [2, false],
    ]);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'SHOWS_COPIED',
        entityId: 100,
        after: { businessDate: NEXT, copies: { 1: [item.id] } },
      }),
    );
  });

  test('a taken slot is skipped with the show in the way, also when that is another copy', async () => {
    show(1);
    show(2, { ScreenId: 2, StartsAtUtc: at(DAY, '11:00') });
    show(3, { BusinessDate: NEXT, StartsAtUtc: at(NEXT, '12:20') });
    const items = await copied('/copy', { showIds: [2, 1], dates: [NEXT], screenIds: [2, 1] });
    const [firstOn2, firstOn1, secondOn2, secondOn1] = items;
    expect(firstOn2).toMatchObject({ sourceShowId: 1, screenId: 2, error: null });
    // Show 1 needs screen 1 until 12:25 with its cleaning.
    expect(firstOn1).toMatchObject({ id: null, error: { code: 'SHOW_OVERLAP' } });
    expect(firstOn1.error.details.shows).toMatchObject([{ id: 3, movieTitle: 'First' }]);
    expect(secondOn2.error.details.shows).toMatchObject([{ id: firstOn2.id }]);
    expect(secondOn1.error.details.shows).toMatchObject([{ id: 3 }]);
    expect(M.Show.rows).toHaveLength(4);
    expect(locked.at(-1)).toBe('[2,1]'); // the SQL takes them in ascending order
  });

  test('one show can be pasted at another time; the rules of a new show hold for every date', async () => {
    show(1);
    const paste = { showIds: [1], dates: [addDays(DAY, -30), DAY, addDays(DAY, 800)], time: '00:30' };
    const [past, today, far] = await copied('/copy', paste);
    expect(past.error).toMatchObject({ code: 'VALIDATION_ERROR', details: [{ path: 'body.time' }] });
    expect(row(today.id)).toMatchObject({ BusinessDate: DAY, StartsAtUtc: at(DAY, '19:00') });
    expect(far.error.details).toMatchObject([{ path: 'body.businessDate' }]);
  });

  test('the clock time stays when the clocks change: never 24 hours later', async () => {
    zone = { IanaName: 'Europe/London', BusinessDayStartHour: 0 };
    const year = new Date().getUTCFullYear() + 1;
    const last = new Date(Date.UTC(year, 2, 31));
    last.setUTCDate(31 - last.getUTCDay());
    const change = last.toISOString().slice(0, 10);
    const before = addDays(change, -1);
    show(1, { BusinessDate: before, StartsAtUtc: at(before, '10:00') });
    const [item] = await copied('/copy', { showIds: [1], dates: [change] });
    expect(item.time).toBe('10:00');
    expect(row(item.id).StartsAtUtc).toEqual(at(change, '09:00'));
  });

  test.each([
    ['the film was deactivated', () => (M.Movie.rows[0].IsActive = false), 'body.movieId'],
    ['the film lost the language', () => (M.MovieLanguage.rows.length = 0), 'body.languageId'],
    ['the film lost the format', () => (M.MovieVideoFormat.rows.length = 0), 'body.movieFormatId'],
    ["the screen can't show the format", () => (M.ScreenFormat.rows.length = 0), 'body.movieFormatId'],
    ['the screen was deactivated', () => (M.Screen.rows[0].IsActive = false), 'body.screenId'],
    ['the cinema was deactivated', () => (M.Cinema.rows[0].IsActive = false), 'body.screenId'],
    ['the film comes out later', () => (M.Movie.rows[0].ReleaseDate = addDays(DAY, 9)), 'body.businessDate'],
  ])('skipped: %s', async (_, change, path) => {
    show(1);
    change();
    const [item] = await copied('/copy', { showIds: [1], dates: [NEXT] });
    expect([item.id, item.error.details.map((d) => d.path)]).toEqual([null, [path]]);
    expect(M.Show.rows).toHaveLength(1);
    expect(audit).not.toHaveBeenCalled();
  });

  test('a busy screen skips its date only', async () => {
    show(1);
    let n = 0;
    db.__setSql((sql) => {
      if (sql !== LOCK_SCREENS_SQL) return [zone];
      n += 1;
      return [{ locked: n === 2 ? -1 : 0 }];
    });
    const items = await copied('/copy', { showIds: [1], dates: [NEXT, addDays(DAY, 2)] });
    expect(items.map((i) => i.error?.code ?? null)).toEqual(['SERVICE_BUSY', null]);
  });

  test('after 15 seconds no other date is started', async () => {
    show(1);
    const real = Date.now;
    let late = 0;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => real() + late);
    audit.mockImplementationOnce(async () => {
      late = 16000;
    });
    try {
      const items = await copied('/copy', { showIds: [1], dates: [NEXT, addDays(DAY, 2)] });
      expect(items.map((i) => i.error?.code ?? null)).toEqual([null, 'SERVICE_BUSY']);
    } finally {
      spy.mockRestore();
    }
  });

  test('what the request itself may not ask', async () => {
    show(1);
    show(2, { StartsAtUtc: at(DAY, '15:00') });
    show(3, { CinemaId: 200, ScreenId: 3 });
    const body = { showIds: [1], dates: [NEXT] };
    expect(paths(await post('/copy', { ...body, showIds: [1, 99] }))).toEqual(['body.showIds.1']);
    expect(paths(await post('/copy', { ...body, showIds: [1, 3] }))).toEqual(['body.showIds.1']);
    expect(paths(await post('/copy', { ...body, screenIds: [1, 3, 4, 99] }))).toEqual([
      'body.screenIds.1',
      'body.screenIds.2',
      'body.screenIds.3',
    ]);
    expect(paths(await post('/copy', { ...body, showIds: [1, 2], time: '10:00' }))).toEqual(['body.time']);
    expect(paths(await post('/copy', { ...body, dates: [NEXT, NEXT] }))).toEqual(['body.dates.1']);
    const month = Array.from({ length: 31 }, (_, i) => addDays(DAY, i + 1));
    const many = { showIds: [1, 2, 4, 5, 6, 7, 8], dates: month };
    expect(paths(await post('/copy', many))).toEqual(['body.dates']);
    expect(M.Show.rows).toHaveLength(3);
  });

  test("permission and scope: another cinema's or company's ids are refused like unknown ones", async () => {
    show(1);
    show(3, { CinemaId: 200, ScreenId: 3 });
    const body = { showIds: [1], dates: [NEXT] };
    const day = { cinemaId: 100, fromDate: DAY, dates: [NEXT] };
    refused(await post('/copy', body, BOX_A), 403);
    refused(await post('/copy-days', day, BOX_A), 403);
    await withPrincipal(ADMIN_A, { permissions: { Schedules: ['edit', 'read'] } }, async () => {
      refused(await post('/copy', body), 403);
      refused(await post('/copy-days', day), 403);
    });
    expect(paths(await post('/copy', body, ADMIN_B))).toEqual(['body.showIds.0']);
    expect(paths(await post('/copy-days', day, ADMIN_B))).toEqual(['body.cinemaId']);
    await withPrincipal(SITE_A, { permissions: { Schedules: ['create'] } }, async () => {
      const other = refused(await post('/copy', { ...body, showIds: [3] }, SITE_A), 400);
      const unknown = refused(await post('/copy', { ...body, showIds: [99] }, SITE_A), 400);
      expect(other.details).toEqual(unknown.details);
      const screen = refused(await post('/copy', { ...body, screenIds: [3] }, SITE_A), 400);
      const none = refused(await post('/copy', { ...body, screenIds: [99] }, SITE_A), 400);
      expect(screen.details).toEqual(none.details);
      expect(paths(await post('/copy-days', { ...day, cinemaId: 200 }, SITE_A))).toEqual(['body.cinemaId']);
      expect(await copied('/copy', body, SITE_A)).toMatchObject([{ error: null }]);
    });
  });
});

describe('copying a day', () => {
  test('every show of the cinema that is not cancelled, or those of the chosen screens', async () => {
    show(1, { StartsAtUtc: at(DAY, '15:00') });
    show(2, { ScreenId: 2, Status: 'CLOSED' });
    show(3, { CinemaId: 200, ScreenId: 3 });
    show(4, { Status: 'CANCELLED' });
    show(5, { BusinessDate: addDays(DAY, -1), StartsAtUtc: at(addDays(DAY, -1), '10:00') });
    const day = { cinemaId: 100, fromDate: DAY, dates: [NEXT, addDays(DAY, 2)] };
    const items = await copied('/copy-days', day);
    expect(items.map((i) => [i.sourceShowId, i.businessDate, i.error])).toEqual([
      [2, NEXT, null],
      [1, NEXT, null],
      [2, addDays(DAY, 2), null],
      [1, addDays(DAY, 2), null],
    ]);
    expect(audit).toHaveBeenCalledTimes(2);
    // Sent again, every slot is taken: nothing is made twice.
    const again = await copied('/copy-days', day);
    expect(again.map((i) => i.error.code)).toEqual(Array(4).fill('SHOW_OVERLAP'));
    const some = { ...day, dates: [addDays(DAY, 3)], screenIds: [2] };
    expect((await copied('/copy-days', some)).map((i) => i.sourceShowId)).toEqual([2]);
    expect(await copied('/copy-days', { ...day, fromDate: addDays(DAY, 9) })).toEqual([]);
    expect(paths(await post('/copy-days', { ...day, screenIds: [3] }))).toEqual(['body.screenIds.0']);
  });

  test("a manager's day is that cinema's only, also with more cinemas in their list", async () => {
    show(1);
    show(3, { CinemaId: 200, ScreenId: 3 });
    const changes = { permissions: { Schedules: ['create'] }, cinemaIds: [100, 200] };
    await withPrincipal(SITE_A, changes, async () => {
      const items = await copied('/copy-days', { cinemaId: 100, fromDate: DAY, dates: [NEXT] }, SITE_A);
      expect(items.map((i) => i.sourceShowId)).toEqual([1]);
    });
  });

  test('more than 200 copies are refused before anything is made', async () => {
    for (let i = 0; i < 101; i += 1) show(i + 1, { StartsAtUtc: new Date(+at(DAY, '02:00') + i * 6e4) });
    const day = { cinemaId: 100, fromDate: DAY, dates: [NEXT, addDays(DAY, 2)] };
    expect(paths(await post('/copy-days', day))).toEqual(['body.dates']);
    expect(M.Show.rows).toHaveLength(101);
  });

  test('30 copies on one date take as many queries as one', async () => {
    M.Movie.rows[0].DurationMinutes = 30;
    const add = (Id, extra) => {
      show(Id, { IntervalMinutes: 0, ...extra });
      M.ShowPrice.rows.push({ Id, TenantId: 10, ShowId: Id, SeatCategoryId: 1, PricePaise: 100 });
      M.ShowSalesChannel.rows.push({ Id, TenantId: 10, ShowId: Id, SalesChannelId: 1, IsOpen: true });
    };
    const count = async (fromDate, to) => {
      const before = db.__calls.n;
      const items = await copied('/copy-days', { cinemaId: 100, fromDate, dates: [to] });
      expect(items.filter((i) => i.error)).toEqual([]);
      return [items.length, db.__calls.n - before];
    };
    add(1);
    const [, one] = await count(DAY, addDays(DAY, 5));
    for (let i = 0; i < 30; i += 1)
      add(100 + i, {
        ScreenId: 1 + (i % 2),
        BusinessDate: NEXT,
        StartsAtUtc: new Date(+at(NEXT, '01:00') + Math.floor(i / 2) * 60 * 6e4),
      });
    expect(await count(NEXT, addDays(DAY, 6))).toEqual([30, one]);
  });
});
