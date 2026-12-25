'use strict';
// Opening, taking off sale, closing and cancelling a show, and changing prices and channels while it sells
// (docs/backoffice.md → One state), through the real app over the fake DB. The SQL that makes the seats and
// quotas is only counted here; what it writes: showSales.int.test.js.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({
    Show: {},
    ShowPrice: {},
    PriceHistory: {},
    ShowSalesChannel: {},
    ShowSeat: {},
    SeatHold: {},
    Screen: {},
    ScreenLayout: {},
    Cinema: {},
    State: {},
    TimeZone: {},
    Language: {},
    Movie: {},
    MovieLanguage: {},
    MovieFormat: {},
    MovieVideoFormat: {},
    MovieSoundFormat: {},
    ScreenFormat: {},
    CensorRating: {},
    MovieRebate: {},
    MovieSalesChannel: {},
    SeatCategory: {},
    SalesChannel: {},
  }),
);
// Ending the holds that ran out is the booking engine's own statement: release.int.test.js.
// So is everything it does to bookings: cancelShow.int.test.js there.
jest.mock('@cbp/booking-core', () => ({
  endExpiredHolds: jest.fn(async () => 0),
  countBookings: jest.fn(),
  endShowSales: jest.fn(),
}));
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const db = require('@cbp/db');
const { endExpiredHolds, countBookings, endShowSales } = require('@cbp/booking-core');
const { audit } = require('@cbp/common/audit');
const { TaxError } = require('@cbp/tax');
const { addDays } = require('@cbp/common/time');
const { LOCK_SCREENS_SQL } = require('../src/services/screenLock');
const { CINEMA_CLOCK_SQL } = require('../src/services/cinemaClock');
const { RECALCULATE_BLOCKS_SQL } = require('../src/services/showSeats');
const SALES = require('../src/services/showSales.service');
const { isTaxFacts, taxFacts } = require('./fakeTaxFacts');
const { makeApp, bearer, refused, withPrincipal, ADMIN_A, ADMIN_B, BOX_A, SITE_A } = require('./helpers');

const BASE = '/api/admin/shows';
const M = db.__models;
const DAY = addDays(new Date().toISOString().slice(0, 10), 10);
const seed = (r) => ({ TenantId: 10, IsActive: true, RowVersion: Buffer.alloc(8, 7), ...r });
const post = (path, body, p = ADMIN_A) =>
  request(app).post(`${BASE}${path}`).set('Authorization', bearer(p)).send(body);
const put = (body, p = ADMIN_A) =>
  request(app).put(`${BASE}/1/sales`).set('Authorization', bearer(p)).send(body);
const show = () => M.Show.rows[0];
const rv = (row = show()) => row.RowVersion.toString('base64');
const act = (name, p, extra) => post(`/1/${name}`, { rowVersion: rv(), ...extra }, p);
const sold = (total, confirmed = total) => countBookings.mockResolvedValue({ total, confirmed });

const NAMES = Object.entries({ ...SALES, RECALCULATE_BLOCKS_SQL }).filter(([k]) => k.endsWith('_SQL'));
let app;
let ran;
let categories;
let tax;
let underLock;
beforeEach(() => {
  for (const m of Object.values(M)) m.rows.length = 0;
  audit.mockClear();
  sold(0);
  endShowSales.mockReset().mockResolvedValue({ holds: 0, bookings: 0, seats: 0 });
  ran = [];
  underLock = () => {};
  categories = [
    { Id: 1, Name: 'Gold' },
    { Id: 2, Name: 'Silver' },
  ];
  db.__setSql((sql, { bind }) => {
    if (isTaxFacts(sql)) return taxFacts(M, bind);
    if (sql === CINEMA_CLOCK_SQL) return [{ IanaName: 'Asia/Kolkata', BusinessDayStartHour: 6 }];
    if (sql === LOCK_SCREENS_SQL) {
      underLock();
      return [{ locked: 0 }];
    }
    const [name] = NAMES.find(([, text]) => text === sql);
    if (name === 'LAYOUT_CATEGORIES_SQL') return categories;
    ran.push(name);
    return [];
  });
  tax = jest.fn(async (ctx, { sellingPricePaise }) => {
    if (sellingPricePaise === 10600) throw new TaxError('TAX_RATE_NOT_FOUND', 'no rate');
    return {
      grossPaise: sellingPricePaise,
      taxableBasePaise: sellingPricePaise,
      parts: [{ code: 'NET', amountPaise: sellingPricePaise }],
      rebatePaise: 0,
      receivablePaise: sellingPricePaise,
    };
  });
  app = makeApp(undefined, {}, { procedures: { hasTax: true, hasRebate: false, taxBreakup: tax } });
  M.Cinema.rows.push(seed({ Id: 100, StateId: 27, TimeZoneId: 1, BusinessDayStartHour: 6 }));
  M.State.rows.push(seed({ Id: 27, GstStateCode: '27' }));
  M.TimeZone.rows.push(seed({ Id: 1, IanaName: 'Asia/Kolkata' }));
  M.Language.rows.push(seed({ Id: 1, Code: 'HI' }));
  M.Screen.rows.push(seed({ Id: 1, CinemaId: 100, Name: 'Screen 1' }));
  M.Movie.rows.push(
    seed({ Id: 1, Title: 'First', DurationMinutes: 120, CensorRatingId: 1, ReleaseDate: addDays(DAY, -5) }),
  );
  for (const MovieFormatId of [1, 2]) {
    M.MovieVideoFormat.rows.push(seed({ Id: MovieFormatId, MovieId: 1, MovieFormatId }));
    M.ScreenFormat.rows.push(seed({ Id: MovieFormatId, ScreenId: 1, MovieFormatId }));
  }
  M.MovieLanguage.rows.push(seed({ Id: 1, MovieId: 1, LanguageId: 1 }));
  M.MovieFormat.rows.push({ Id: 1, Is3D: false }, { Id: 2, Is3D: true });
  M.SeatCategory.rows.push(seed({ Id: 1 }), seed({ Id: 2 }));
  M.SalesChannel.rows.push(
    seed({ Id: 1, Name: 'Web', Code: 'WEB', ChannelType: 'ONLINE', AllowedModules: '["TICKETING"]' }),
  );
  M.ShowSalesChannel.rows.push(seed({ Id: 1, ShowId: 1, SalesChannelId: 1, IsOpen: true }));
  const layout = (Id, Version, EffectiveFromDate, EffectiveToDate, Status = 'PUBLISHED') =>
    seed({ Id, ScreenId: 1, Version, EffectiveFromDate, EffectiveToDate, Status });
  M.ScreenLayout.rows.push(
    layout(11, 1, null, addDays(DAY, -1)),
    layout(12, 2, DAY, DAY),
    layout(13, 3, addDays(DAY, 1), null),
    layout(14, 4, null, null, 'DRAFT'),
  );
  const price = (SeatCategoryId, PricePaise, Price3dPaise) =>
    seed({ Id: SeatCategoryId, ShowId: 1, SeatCategoryId, PricePaise, Price3dPaise });
  M.ShowPrice.rows.push(price(1, '25000', '30000'), price(2, '25000', null));
  M.Show.rows.push(
    seed({
      Id: 1,
      CinemaId: 100,
      ScreenId: 1,
      MovieId: 1,
      LanguageId: 1,
      MovieFormatId: 1,
      CensorRatingId: 1,
      ScreenLayoutId: null,
      BusinessDate: DAY,
      StartsAtUtc: new Date(`${DAY}T10:00:00Z`),
      EndsAtUtc: new Date(`${DAY}T12:00:00Z`),
      Status: 'DRAFT',
      OpenedAtUtc: null,
    }),
  );
});
const opened = () => Object.assign(show(), { Status: 'OPEN', ScreenLayoutId: 12, OpenedAtUtc: new Date() });

describe('opening a show', () => {
  test('uses the layout of its date, asks the tax of each different price once, and makes its seats', async () => {
    const res = await act('open');
    expect([res.status, res.body.status, res.body.screenLayoutId]).toEqual([200, 'OPEN', 12]);
    expect(res.body.openedAtUtc).toBeTruthy();
    expect(tax.mock.calls.map(([, i]) => i.sellingPricePaise)).toEqual([25000]);
    expect(ran).toEqual(['INSERT_SHOW_SEATS_SQL', 'INSERT_QUOTAS_SQL', 'RECALCULATE_BLOCKS_SQL']);
    expect(audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'SHOW_OPENED', entityId: 1 }),
    );
  });

  test('every category needs a price above 0, and a 3D show an extra on top, which may be 0', async () => {
    M.ShowPrice.rows[1].PricePaise = '0';
    const plain = refused(await act('open'), 422);
    expect(plain.details).toEqual({
      reason: 'PRICES_MISSING',
      column: 'pricePaise',
      categories: [{ seatCategoryId: 2, name: 'Silver' }],
    });
    show().MovieFormatId = 2;
    M.ShowPrice.rows[0].Price3dPaise = null;
    const threeD = refused(await act('open'), 422);
    expect([threeD.details.column, threeD.details.categories.length]).toEqual(['pricePaise', 1]);
    M.ShowPrice.rows[1].PricePaise = '25000';
    M.ShowPrice.rows[1].Price3dPaise = '0';
    const noExtra = refused(await act('open'), 422);
    expect(noExtra.details).toMatchObject({
      column: 'price3dPaise',
      categories: [{ seatCategoryId: 1 }],
    });
    expect(show().Status).toBe('DRAFT');
    M.ShowPrice.rows[0].Price3dPaise = '3000';
    tax.mockClear();
    expect((await act('open')).status).toBe(200);
    expect(tax.mock.calls.map(([, i]) => i.sellingPricePaise).sort()).toEqual([25000, 28000]);
  });

  test('a price the tax procedure refuses names its category (D105); a wrong fact names its reason', async () => {
    M.ShowPrice.rows[1].PricePaise = '10600';
    expect(refused(await act('open'), 422).details).toEqual({
      reason: 'TAX_REFUSED',
      categories: [{ seatCategoryId: 2, name: 'Silver', pricePaise: 10600, taxReason: 'TAX_RATE_NOT_FOUND' }],
    });
    M.State.rows[0].GstStateCode = null;
    expect(refused(await act('open'), 422).details).toEqual({ reason: 'TAX_STATE_CODE_MISSING' });
    expect(ran).toEqual([]);
  });

  test.each([
    ['SHOW_STARTED', () => (show().StartsAtUtc = new Date(Date.now() - 1000))],
    ['NOT_DRAFT', () => opened()],
    ['NO_LAYOUT', () => M.ScreenLayout.rows.splice(1, 1)],
    ['REF_INACTIVE', () => (M.Movie.rows[0].IsActive = false)],
    ['REF_INACTIVE', () => (M.Cinema.rows[0].IsActive = false)],
    ['REF_INACTIVE', () => (M.Screen.rows[0].IsActive = false)],
  ])('409 %s', async (reason, arrange) => {
    arrange();
    const before = show().Status;
    expect(refused(await act('open'), 409).details).toEqual({ reason });
    expect(show().Status).toBe(before);
    expect(ran).toEqual([]);
  });

  test.each([
    ['businessDate', () => (M.Movie.rows[0].ReleaseDate = addDays(DAY, 1))],
    ['movieFormatId', () => (M.ScreenFormat.rows.length = 0)],
    ['movieFormatId', () => (M.MovieVideoFormat.rows.length = 0)],
    ['languageId', () => (M.MovieLanguage.rows.length = 0)],
  ])('a film or screen changed since the draft was saved refuses it (%s)', async (field, changeIt) => {
    changeIt();
    const res = await act('open');
    expect([res.status, res.body.error.details]).toEqual([
      409,
      { reason: 'NOT_ALLOWED_NOW', problems: [{ field, message: expect.any(String) }] },
    ]);
    expect(show().Status).toBe('DRAFT');
  });

  test('a price or a layout that changed after the tax check is not sold: 409 STALE_WRITE', async () => {
    underLock = () => (show().RowVersion = Buffer.alloc(8, 9));
    expect(refused(await act('open'), 409).code).toBe('STALE_WRITE');
    M.ShowPrice.rows.push(seed({ Id: 3, ShowId: 1, SeatCategoryId: 3, PricePaise: '40000' }));
    underLock = () => categories.push({ Id: 3, Name: 'Sofa' });
    expect(refused(await act('open'), 409).code).toBe('STALE_WRITE');
    expect(ran).toEqual([]);
  });

  test('several at once: each on its own, with the reason of the ones refused', async () => {
    M.Show.rows.push({ ...show(), Id: 2, RowVersion: Buffer.alloc(8, 8) });
    const res = await post('/open', {
      shows: [
        { id: 2, rowVersion: rv(M.Show.rows[1]) },
        { id: 1, rowVersion: rv() },
        { id: 99, rowVersion: rv() },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.items).toMatchObject([
      { id: 2, opened: false, error: { details: { reason: 'PRICES_MISSING' } } },
      { id: 1, opened: true, error: null },
      { id: 99, opened: false, error: { code: 'NOT_FOUND', details: null } },
    ]);
    const many = Array.from({ length: 51 }, (_, i) => ({ id: i + 1, rowVersion: rv() }));
    refused(await post('/open', { shows: many }), 400);
  });

  test('a fault of the database is a 500, not a refused show', async () => {
    tax.mockRejectedValue(new Error('broken'));
    refused(await post('/open', { shows: [{ id: 1, rowVersion: rv() }] }), 500);
  });
});

describe('after it is open', () => {
  test('taken off sale it is a clean draft again; closed it only stops selling', async () => {
    opened();
    const draft = await act('take-off-sale');
    expect(draft.body).toMatchObject({ status: 'DRAFT', screenLayoutId: null, openedAtUtc: null });
    expect(ran).toEqual(['CLEAR_SEATS_SQL']);
    opened();
    const closed = await act('close');
    expect(closed.body).toMatchObject({ status: 'CLOSED', screenLayoutId: 12 });
    expect(ran).toHaveLength(1);
  });

  test('a show that ever had a booking stays on sale: 409 HAS_BOOKINGS, a cancelled booking counts', async () => {
    opened();
    sold(1, 0);
    expect(refused(await act('take-off-sale'), 409).details).toEqual({ reason: 'HAS_BOOKINGS', bookings: 1 });
    expect(show()).toMatchObject({ Status: 'OPEN', ScreenLayoutId: 12 });
    expect(ran).toEqual([]);
  });

  test('cancelling with confirmed bookings needs cancelBookings, and Bookings:edit for it', async () => {
    opened();
    sold(3, 2);
    expect(refused(await act('cancel'), 409).details).toEqual({ reason: 'HAS_BOOKINGS', bookings: 2 });
    expect(show()).toMatchObject({ Status: 'OPEN', ScreenLayoutId: 12 });
    const yes = { cancelBookings: true };
    const permissions = { Schedules: ['read', 'edit'], Bookings: ['read'] };
    await withPrincipal(ADMIN_A, { permissions }, async () => {
      refused(await act('cancel', ADMIN_A, yes), 403);
      refused(await act('cancel', ADMIN_A), 409);
    });
    expect(endShowSales).not.toHaveBeenCalled();

    endShowSales.mockResolvedValue({ holds: 1, bookings: 2, seats: 5 });
    const res = await act('cancel', ADMIN_A, yes);
    // Its seats and layout stay: they show who had which seat (D111).
    expect(res.body).toMatchObject({ status: 'CANCELLED', screenLayoutId: 12 });
    expect(ran).toEqual([]);
    expect(endShowSales).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 10 }), 1, {
      by: expect.stringMatching(/^staff:\d+$/),
      reason: 'Show cancelled',
    });
    expect(audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'SHOW_CANCELLED',
        after: expect.objectContaining({ bookingsCancelled: 2, holdsEnded: 1 }),
      }),
    );
  });

  test('bookings that were all cancelled before are no question, but the seats stay', async () => {
    opened();
    sold(1, 0);
    expect((await act('cancel')).body).toMatchObject({ status: 'CANCELLED', screenLayoutId: 12 });
    expect(ran).toEqual([]);
  });

  test('a hold that is still running keeps it on sale: 409 SEATS_SOLD', async () => {
    opened();
    M.SeatHold.rows.push({ TenantId: 10, ShowId: 1, Id: 9, Status: 'ACTIVE' });
    expect(refused(await act('take-off-sale'), 409).details).toEqual({ reason: 'SEATS_SOLD' });
    M.SeatHold.rows[0].Status = 'EXPIRED';
    expect((await act('take-off-sale')).body.status).toBe('DRAFT');
    expect(endExpiredHolds).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 10 }), 1);
  });

  test('a draft, an open and a closed show can be cancelled, once', async () => {
    for (const Status of ['DRAFT', 'OPEN', 'CLOSED']) {
      Object.assign(show(), { Status, CancelledAtUtc: null });
      const res = await act('cancel');
      expect(res.body).toMatchObject({ status: 'CANCELLED', screenLayoutId: null });
      expect(res.body.cancelledAtUtc).toBeTruthy();
    }
    expect(refused(await act('cancel'), 409).details).toEqual({ reason: 'SHOW_CANCELLED' });
  });

  test('a day after its end only a draft can still be cancelled: its seats may be purged (D111)', async () => {
    opened();
    const ended = (hours) => (show().EndsAtUtc = new Date(Date.now() - hours * 36e5));
    for (const Status of ['OPEN', 'CLOSED']) {
      Object.assign(show(), { Status });
      ended(25);
      expect(refused(await act('cancel'), 409).details).toEqual({ reason: 'SHOW_ENDED' });
      expect(show()).toMatchObject({ Status, ScreenLayoutId: 12 });
    }
    // nor by making it a draft first
    show().Status = 'OPEN';
    expect(refused(await act('take-off-sale'), 409).details).toEqual({ reason: 'SHOW_ENDED' });
    expect(ran).toEqual([]);
    ended(23);
    expect((await act('cancel')).body.status).toBe('CANCELLED');
    Object.assign(show(), { Status: 'DRAFT', CancelledAtUtc: null });
    ended(25);
    expect((await act('cancel')).body.status).toBe('CANCELLED');
  });

  test('a show that is not open cannot be closed, taken off sale or repriced', async () => {
    for (const res of [await act('close'), await act('take-off-sale'), await put({ rowVersion: rv() })])
      expect(refused(res, 409).code).toBe('SHOW_NOT_OPEN');
  });

  test('an old rowVersion is refused everywhere', async () => {
    opened();
    const rowVersion = Buffer.alloc(8, 1).toString('base64');
    for (const res of [
      await post('/1/open', { rowVersion }),
      await post('/1/take-off-sale', { rowVersion }),
      await post('/1/close', { rowVersion }),
      await post('/1/cancel', { rowVersion }),
      await put({ rowVersion, prices: [] }),
    ])
      expect(refused(res, 409).code).toBe('STALE_WRITE');
  });
});

describe('prices and channels of an open show', () => {
  const PRICES = [
    { seatCategoryId: 1, pricePaise: 25000, price3dPaise: 30000 },
    { seatCategoryId: 2, pricePaise: 26000, price3dPaise: null },
  ];
  beforeEach(opened);

  test('only a changed price is taxed and kept in the history; the show gets a new version', async () => {
    const before = rv();
    const res = await put({ rowVersion: before, prices: PRICES });
    expect(res.status).toBe(200);
    expect(res.body.prices).toEqual(PRICES);
    expect(res.body.rowVersion).not.toBe(before);
    expect(tax.mock.calls.map(([, i]) => i.sellingPricePaise)).toEqual([26000]);
    expect(M.PriceHistory.rows).toMatchObject([
      { SeatCategoryId: 2, NewPricePaise: 26000, Source: 'MANUAL' },
    ]);
  });

  test('nothing can be changed once the show has ended', async () => {
    show().EndsAtUtc = new Date(Date.now() - 1000);
    const res = await put({ rowVersion: rv(), prices: PRICES });
    expect(refused(res, 409).code).toBe('SHOW_NOT_OPEN');
    expect(tax).not.toHaveBeenCalled();
    expect(M.PriceHistory.rows).toEqual([]);
  });

  test('a wrong sales channel is refused before the tax of the prices is asked', async () => {
    const salesChannels = [{ salesChannelId: 9, isOpen: true }];
    const res = await put({ rowVersion: rv(), prices: PRICES, salesChannels });
    expect(refused(res, 400).details[0].path).toBe('body.salesChannels.0.salesChannelId');
    expect(tax).not.toHaveBeenCalled();
  });

  test('a price cannot be emptied, set to 0 or be one without a tax', async () => {
    for (const [pricePaise, reason] of [
      [null, 'PRICES_MISSING'],
      [0, 'PRICES_MISSING'],
      [10600, 'TAX_REFUSED'],
    ]) {
      const prices = [PRICES[0], { ...PRICES[1], pricePaise }];
      expect(refused(await put({ rowVersion: rv(), prices }), 422).details.reason).toBe(reason);
    }
    expect(refused(await put({ rowVersion: rv(), prices: [PRICES[0]] }), 422).details.reason).toBe(
      'PRICES_MISSING',
    );
    expect(M.PriceHistory.rows).toEqual([]);
  });

  test('channels close and open without the tax procedure or the Pricing permission', async () => {
    const all = ['create', 'delete', 'edit', 'read'];
    await withPrincipal(ADMIN_A, { permissions: { Schedules: all } }, async () => {
      const closed = await put({ rowVersion: rv(), salesChannels: [{ salesChannelId: 1, isOpen: false }] });
      expect(closed.body.salesChannels[0].isOpen).toBe(false);
      const same = await put({ rowVersion: rv() });
      expect(same.body.salesChannels[0].isOpen).toBe(false);
      refused(await put({ rowVersion: rv(), prices: PRICES }), 403);
    });
    expect(tax).not.toHaveBeenCalled();
    const unknown = await put({ rowVersion: rv(), salesChannels: [{ salesChannelId: 9, isOpen: true }] });
    expect(refused(unknown, 400).details[0].path).toBe('body.salesChannels.0.salesChannelId');
  });
});

test('another company and a cinema out of scope get 404, a role without Schedules 403', async () => {
  const names = ['open', 'take-off-sale', 'close', 'cancel'];
  await withPrincipal(
    SITE_A,
    { cinemaIds: [200], permissions: { Schedules: ['edit', 'read'] } },
    async () => {
      for (const p of [ADMIN_B, SITE_A]) {
        for (const name of names) refused(await act(name, p), 404);
        refused(await put({ rowVersion: rv() }, p), 404);
      }
    },
  );
  for (const name of names) refused(await act(name, BOX_A), 403);
  refused(await put({ rowVersion: rv() }, BOX_A), 403);
  expect(show().Status).toBe('DRAFT');
});
