'use strict';
// The statements of a hold, its release and the seat map, against a scripted database: their order is the lock
// order every path must keep (docs/booking-engine.md), and each row count that is wrong must stop the hold.
// What the statements themselves do is tested on a real SQL Server (*.int.test.js).
const mockDb = { open: null, models: {}, query: jest.fn() };
jest.mock('@cbp/db', () => {
  const guard = jest.requireActual('@cbp/db');
  const inTransaction = async (ctx, fn) => {
    const outer = mockDb.open;
    mockDb.open = outer ?? {};
    try {
      return await fn();
    } finally {
      mockDb.open = outer;
    }
  };
  return {
    ...guard,
    currentTransaction: () => mockDb.open,
    withTransaction: inTransaction,
    withDeadlockRetry: (fn) => fn(),
    getModels: () => mockDb.models,
    getSequelize: () => ({ query: mockDb.query }),
  };
});
jest.mock('@cbp/tax/ticket', () => {
  class TaxError extends Error {
    constructor(code) {
      super(code);
      this.code = code;
    }
  }
  return { TaxError, createTicketTax: () => mockDb.tax };
});

const { TaxError } = require('@cbp/tax/ticket');
const { createBooking } = require('../src');

const ctx = { tenantId: 1, userId: null, cinemaIds: null };
const { limitsOf } = require('../src/hoarding');

const guest = { side: 'ONLINE', salesChannelId: 7, guestSessionId: 5, cinemaIds: null };
const pos = { side: 'POS', salesChannelId: 8, partnerId: 6, cinemaIds: [2] };
const input = { showId: 3, seatIds: [12, 11] };
const OPENED = new Date('2027-01-01T00:00:00Z');
const inHours = (n) => new Date(Date.now() + n * 36e5);

/** What each kind of statement answers, by the words that tell it apart. */
const KINDS = [
  ['lockShow', /FROM dbo\.Show sh WITH \(HOLDLOCK/],
  ['channel', /FROM Master\.SalesChannel/],
  ['categories', /JOIN dbo\.ShowPrice/],
  ['endOwnHold', /OUTPUT INSERTED\.Id\s+FROM dbo\.SeatHold h/],
  ['livePayment', /COUNT\(\*\) AS n FROM dbo\.Payment/],
  ['insertHold', /INSERT INTO dbo\.SeatHold \(/],
  ['insertSeats', /INSERT INTO dbo\.SeatHoldSeat/],
  ['ownQuota', /^SELECT SalesChannelId, SeatCategoryId, Seats/],
  ['changeQuota', /UsedSeats = q\.UsedSeats \+/],
  ['insertQuota', /INSERT INTO dbo\.SeatHoldQuota/],
  ['returnQuota', /UsedSeats = q\.UsedSeats -/],
  ['freeSeats', /SET Status = 'AVAILABLE'/],
  ['claimSeats', /SET Status = 'HELD'/],
  ['releaseHold', /^UPDATE dbo\.SeatHold\s+SET Status = CASE[^;]*Id = \$holdId/],
  ['runningHold', /AS RunsSeconds/],
  ['extendHold', /ExtensionCount = ExtensionCount \+ 1/],
  ['extendSeats', /SET HoldExpiresAtUtc = DATEADD/],
  ['findHold', /TRY_CAST\(\$holdPublicId/],
  ['lockBuyer', /sp_getapplock/],
  ['held', /AS BySession/],
  ['holdSeats', /^SELECT x\.\*, c\.Name AS Category/],
  ['asked', /AS GroupSeats/],
  ['refused', /AS Label|^SELECT s\.Id, s\.Label/],
  ['layoutCategories', /c\.IconSha256/],
  ['layoutSeats', /s\.GridX/],
  ['status', /STRING_AGG/],
  ['expiredQuota', /AS Seats\s+FROM OPENJSON\(\$showIds\)/],
];
const kindOf = (sql) => KINDS.find(([, re]) => re.test(sql))?.[0] ?? sql;

let answers;
let ran;
let booking;
const show = (extra) => ({
  Id: 3,
  CinemaId: 2,
  MovieId: 4,
  LanguageId: 1,
  ScreenLayoutId: 9,
  Status: 'OPEN',
  StartsAtUtc: inHours(24),
  EndsAtUtc: inHours(26),
  OpenedAtUtc: OPENED,
  BookingOpensAtUtc: null,
  BookingClosesMinutes: -10,
  ...extra,
});
const seat = (Id, extra) => ({
  Id: String(Id),
  Label: `A${Id}`,
  SeatCategoryId: 1,
  Category: 'Gold',
  CoupleGroup: null,
  GroupSeats: 0,
  ...extra,
});
const category = (extra) => ({
  SeatCategoryId: 1,
  PricePaise: '1000',
  OpensAtUtc: null,
  LimitSeats: null,
  UsedSeats: null,
  NotOpenYet: 0,
  ...extra,
});

beforeEach(() => {
  ran = [];
  answers = {
    lockShow: [{ ...show(), NowUtc: new Date() }],
    channel: [
      {
        IsActive: true,
        ChannelType: 'ONLINE',
        AllowedModules: '["TICKETING"]',
        IsOpen: true,
        FilmRefused: 0,
      },
    ],
    categories: [category()],
    expiredQuota: [],
    lockBuyer: [{ n: 0 }],
    held: [{ BySession: 0, ByAddress: 0, HeldSeconds: 0 }],
    asked: [seat(11), seat(12)],
    endOwnHold: [],
    livePayment: [{ n: 0 }],
    insertHold: [{ Id: '50', PublicId: 'P', Status: 'ACTIVE', ExpiresAtUtc: inHours(1), TotalPaise: '2000' }],
    insertSeats: [{ n: 2 }],
    ownQuota: [],
    changeQuota: [{ n: 1 }],
    insertQuota: [{ n: 1 }],
    returnQuota: [{ n: 1 }],
    freeSeats: [{ n: 2 }],
    claimSeats: [{ n: 2 }],
    releaseHold: [{ n: 1 }],
    findHold: [
      {
        Id: '50',
        PublicId: 'P',
        ShowId: 3,
        CinemaId: 2,
        Status: 'ACTIVE',
        ExpiresAtUtc: OPENED,
        TotalPaise: '2000',
      },
    ],
    runningHold: [
      {
        SeatCount: 2,
        ExtensionCount: 0,
        PaymentStartedAtUtc: null,
        MovieId: 4,
        MaxHoldExtensions: null,
        RunsSeconds: 200,
      },
    ],
    extendHold: [{ n: 1 }],
    extendSeats: [{ n: 2 }],
    holdSeats: [],
    layoutCategories: [{ Id: 1, Name: 'Gold', ColorHex: '#FFAA00', IconSha256: null }],
    layoutSeats: [
      {
        Id: '11',
        GridX: 0,
        GridY: 0,
        SeatCategoryId: 1,
        Label: 'A11',
        SeatType: 'NORMAL',
        CoupleGroup: null,
      },
      { Id: '12', GridX: 1, GridY: 0, SeatCategoryId: 1, Label: 'A12', SeatType: 'COUPLE', CoupleGroup: 1 },
    ],
    status: [{ LayoutId: 9, Seats: 'AT' }],
  };
  mockDb.open = null;
  mockDb.query.mockReset();
  mockDb.query.mockImplementation(async (sql, { bind }) => {
    const kind = kindOf(sql);
    ran.push([kind, bind]);
    return answers[kind];
  });
  mockDb.models = {
    Show: { findOne: jest.fn(async () => show()) },
    TenantSetting: { findAll: jest.fn(async () => []) },
    ScreenLayout: { findOne: jest.fn(async () => ({ GridRows: 1, GridCols: 2 })) },
    Cinema: { findOne: jest.fn(async () => ({ ShowBrokenSeatsOnline: false })) },
  };
  mockDb.tax = {
    showFacts: jest.fn(async () => ({ gstStateCode: '27', languageCode: 'en', rebateApplicable: false })),
    breakup: jest.fn(async (c, facts, price) => ({
      provider: 'PROCEDURE',
      sellingPricePaise: price,
      components: [],
      netTicketPaise: price,
      roundingPaise: 0,
      taxableBasePaise: price,
      rebatePaise: 0,
      receivablePaise: price,
    })),
  };
  booking = createBooking({ procedures: {}, env: {} });
});
const offline = () => (answers.channel = [{ ...answers.channel[0], ChannelType: 'OFFLINE' }]);
const kinds = () => ran.map(([kind]) => kind);
const bindOf = (kind) => ran.find(([k]) => k === kind)[1];
/** The statements of the claim: everything from the show lock on. */
const claimed = () => kinds().slice(kinds().indexOf('lockShow'));
const refused = (seller = guest, asked = input) =>
  booking.hold(ctx, seller, asked).then(
    () => null,
    (err) => ({ code: err.code, reason: err.details?.reason }),
  );

describe('the claim', () => {
  test('locks in the one order: Show, SeatHold, ShowOnlineQuota, ShowSeat', async () => {
    answers.categories = [category({ LimitSeats: 5, UsedSeats: 1 })];
    answers.endOwnHold = [{ Id: '40' }];
    answers.ownQuota = [{ SalesChannelId: 7, SeatCategoryId: 1, Seats: 1 }];
    const made = await booking.hold(ctx, guest, input);
    expect(claimed()).toEqual([
      'lockShow',
      'channel',
      'categories',
      'lockBuyer',
      'held',
      'endOwnHold',
      'livePayment',
      'insertHold',
      'insertSeats',
      'ownQuota',
      'changeQuota',
      'insertQuota',
      'freeSeats',
      'claimSeats',
    ]);
    // 2 new places less the 1 of the earlier hold, and the whole new number is kept with the hold.
    expect(JSON.parse(bindOf('changeQuota').changes)).toEqual([
      { SeatCategoryId: 1, SalesChannelId: 7, Change: 1 },
    ]);
    expect(JSON.parse(bindOf('insertQuota').places)[0].Seats).toBe(2);
    expect(bindOf('freeSeats').holdId).toBe('40');
    expect(bindOf('claimSeats')).toMatchObject({ holdId: '50', seatIds: '[11,12]', online: 1 });
    expect(bindOf('insertHold')).toMatchObject({ ttlSeconds: 600, totalPaise: 2000, guestSessionId: 5 });
    expect(made).toMatchObject({ id: 'P', totalPaise: 2000 });
    expect(made.seats.map((s) => s.label)).toEqual(['A11', 'A12']);
    expect(mockDb.tax.breakup).toHaveBeenCalledTimes(1);
  });

  test('without a limit nothing is counted; a partner ends no other hold; the box office ignores quotas', async () => {
    await booking.hold(ctx, guest, input);
    expect(claimed()).not.toContain('changeQuota');
    ran = [];
    answers.categories = [category({ LimitSeats: 0, UsedSeats: 0, NotOpenYet: 1, OpensAtUtc: inHours(1) })];
    offline();
    await booking.hold(ctx, { ...pos, holdTtlSeconds: 900 }, input);
    expect(claimed()).toEqual([
      'lockShow',
      'channel',
      'categories',
      'insertHold',
      'insertSeats',
      'claimSeats',
    ]);
    expect(kinds()).not.toContain('held');
    expect(bindOf('claimSeats').online).toBe(0);
    expect(bindOf('insertHold').ttlSeconds).toBe(900);
    ran = [];
    await booking.hold(ctx, { ...pos, holdTtlSeconds: 1e9 }, input);
    expect(bindOf('insertHold').ttlSeconds).toBe(3600);
  });

  test('the limits count under the lock of the buyer, whatever the quote saw', async () => {
    const free = { BySession: 0, ByAddress: 0, HeldSeconds: 0 };
    const query = mockDb.query.getMockImplementation();
    const underLock = (row) =>
      mockDb.query.mockImplementation(async (sql, opts) => {
        answers.held = [kinds().includes('lockBuyer') ? { ...free, ...row } : free];
        return query(sql, opts);
      });
    for (const [row, reason] of [
      [{ ByAddress: 39 }, 'TOO_MANY_HELD'],
      [{ BySession: 19 }, 'TOO_MANY_HELD'],
      [{ HeldSeconds: 1141 }, 'HELD_TOO_LONG'],
    ]) {
      ran = [];
      underLock(row);
      expect(await refused()).toEqual({ code: 'CONFLICT', reason });
      expect(kinds()).not.toContain('endOwnHold');
    }
    // Two holds of 600 seconds an hour: what is left of them.
    ran = [];
    underLock({ HeldSeconds: 1100 });
    await booking.hold(ctx, guest, input);
    expect(bindOf('insertHold').ttlSeconds).toBe(100);
    expect(bindOf('held').sinceSeconds).toBe(-3600);
    // Long holds: the first of two must still count while the second one runs.
    ran = [];
    mockDb.models.TenantSetting.findAll.mockResolvedValueOnce([{ Key: 'HOLD_TTL_SECONDS', Value: '1800' }]);
    underLock({ HeldSeconds: 3590 });
    expect(await refused()).toEqual({ code: 'CONFLICT', reason: 'HELD_TOO_LONG' });
    expect(bindOf('held').sinceSeconds).toBe(-7200);
    ran = [];
    answers.lockBuyer = [{ n: -1 }];
    expect(await refused()).toEqual({ code: 'SERVICE_BUSY', reason: 'HOLD_IN_PROGRESS' });
  });

  test('one seat less than asked stops it', async () => {
    answers.claimSeats = [{ n: 1 }];
    answers.refused = [seat(12)];
    await expect(booking.hold(ctx, guest, input)).rejects.toMatchObject({
      code: 'SEATS_UNAVAILABLE',
      details: { seats: [{ seatId: 12, label: 'A12' }] },
    });
  });

  test('a payment on the way, a channel closed or a category not open yet', async () => {
    answers.endOwnHold = [{ Id: '40' }];
    answers.livePayment = [{ n: 1 }];
    expect(await refused()).toEqual({ code: 'CONFLICT', reason: 'PAYMENT_IN_PROGRESS' });
    expect(kinds()).not.toContain('insertHold');
    answers.endOwnHold = [];
    answers.categories = [category({ OpensAtUtc: inHours(1), NotOpenYet: 1 })];
    expect(await refused()).toEqual({ code: 'SEATS_UNAVAILABLE', reason: 'NOT_OPEN_YET' });
    answers.channel = [];
    expect(await refused()).toEqual({ code: 'CONFLICT', reason: 'CHANNEL_CLOSED' });
  });

  test('a show that went away or moved out of reach is 404; opened again is quoted again', async () => {
    answers.lockShow = [];
    expect(await refused()).toEqual({ code: 'NOT_FOUND', reason: undefined });
    answers.lockShow = [{ ...show({ CinemaId: 99 }), NowUtc: new Date() }];
    const online = answers.channel;
    offline();
    expect((await refused(pos)).code).toBe('NOT_FOUND');
    answers.channel = online;
    answers.lockShow = [{ ...show({ OpenedAtUtc: new Date() }), NowUtc: new Date() }];
    mockDb.tax.breakup.mockClear();
    expect((await refused()).code).toBe('PRICE_MISMATCH');
    expect(mockDb.tax.breakup).toHaveBeenCalledTimes(2);
  });
});

describe('the quote refuses before anything is locked', () => {
  afterEach(() => expect(kinds()).not.toContain('lockShow'));

  test('an unknown show, one not on sale, seats of another layout', async () => {
    mockDb.models.Show.findOne.mockResolvedValueOnce(null);
    expect((await refused()).code).toBe('NOT_FOUND');
    mockDb.models.Show.findOne.mockResolvedValueOnce(show({ Status: 'DRAFT' }));
    expect((await refused()).code).toBe('NOT_FOUND');
    mockDb.models.Show.findOne.mockResolvedValueOnce(show({ Status: 'CLOSED' }));
    expect((await refused()).code).toBe('SHOW_NOT_OPEN');
    answers.asked = [seat(11)];
    expect((await refused()).code).toBe('VALIDATION_ERROR');
  });

  test('more seats than the setting allows; a setting that makes no sense counts as not set', async () => {
    const setting = (Value) =>
      mockDb.models.TenantSetting.findAll.mockResolvedValueOnce([{ Key: 'MAX_SEATS_PER_BOOKING', Value }]);
    setting('1');
    expect((await refused()).code).toBe('VALIDATION_ERROR');
    setting('many');
    answers.asked = [];
    expect((await refused()).code).toBe('VALIDATION_ERROR');
    expect(kinds()).toContain('asked');
  });

  test('the setting is for online only: the box office may sell a group', async () => {
    const seatIds = Array.from({ length: 60 }, (_, i) => i + 1);
    answers.asked = seatIds.map((n) => seat(n));
    expect((await refused(guest, { showId: 3, seatIds })).code).toBe('VALIDATION_ERROR');
    offline();
    expect((await booking.quote(ctx, pos, { showId: 3, seatIds })).seats).toHaveLength(60);
    const tooMany = Array.from({ length: 201 }, (_, i) => i + 1);
    expect((await refused(pos, { showId: 3, seatIds: tooMany })).code).toBe('VALIDATION_ERROR');
  });

  test('a booking as large as the company allows fits, even above the limit per session', async () => {
    const settings = [{ Key: 'MAX_SEATS_PER_BOOKING', Value: '30' }];
    const seatIds = Array.from({ length: 25 }, (_, i) => i + 1);
    answers.asked = seatIds.map((n) => seat(n));
    const ask = () => {
      mockDb.models.TenantSetting.findAll.mockResolvedValueOnce(settings);
      return booking.quote(ctx, guest, { showId: 3, seatIds });
    };
    answers.held = [{ BySession: 0, ByAddress: 0, HeldSeconds: 0 }];
    expect((await ask()).seats).toHaveLength(25);
    answers.held = [{ BySession: 6, ByAddress: 0, HeldSeconds: 0 }];
    await expect(ask()).rejects.toMatchObject({ details: { reason: 'TOO_MANY_HELD' } });
  });

  test('half a couple, too many seats held, no price, nothing to pay, a tax refusal', async () => {
    answers.asked = [seat(11), seat(12, { CoupleGroup: 1, GroupSeats: 2 })];
    expect((await refused()).reason).toBe('COUPLE_SEATS');
    answers.asked = [seat(11), seat(12)];
    answers.held = [{ BySession: 19, ByAddress: 0, HeldSeconds: 0 }];
    expect((await refused()).reason).toBe('TOO_MANY_HELD');
    answers.held = [{ BySession: 0, ByAddress: 39, HeldSeconds: 0 }];
    expect((await refused()).reason).toBe('TOO_MANY_HELD');
    answers.held = [{ BySession: 18, ByAddress: 38, HeldSeconds: 0 }];
    answers.categories = [category({ PricePaise: null })];
    expect((await refused()).code).toBe('SHOW_NOT_OPEN');
    answers.categories = [category()];
    mockDb.tax.breakup.mockResolvedValueOnce({ receivablePaise: 0 });
    expect((await refused()).reason).toBe('ZERO_TOTAL');
    mockDb.tax.breakup.mockRejectedValueOnce(new TaxError('BAD_TAX_RESULT'));
    expect((await refused()).reason).toBe('TAX_UNAVAILABLE');
    mockDb.tax.breakup.mockRejectedValueOnce(new Error('connection lost'));
    await expect(booking.hold(ctx, guest, input)).rejects.toThrow('connection lost');
  });
});

describe('ten more minutes', () => {
  const running = (extra) => (answers.runningHold = [{ ...answers.runningHold[0], ...extra }]);
  const more = (seller = guest) =>
    booking.extend(ctx, seller, 'P').then(
      () => null,
      (err) => err.details?.reason ?? err.code,
    );

  test('the hold first, then its seats, under the show lock; the same time for both', async () => {
    answers.held = [{ BySession: 2, ByAddress: 2, HeldSeconds: 400 }];
    expect(await more()).toBeNull();
    const order = kinds().filter((k) =>
      ['lockShow', 'lockBuyer', 'runningHold', 'extendHold', 'extendSeats'].includes(k),
    );
    expect(order).toEqual(['lockShow', 'lockBuyer', 'runningHold', 'extendHold', 'extendSeats']);
    expect([bindOf('extendHold').seconds, bindOf('extendSeats').seconds]).toEqual([600, 600]);
  });

  test('a visitor once, a partner as often as it may', async () => {
    running({ ExtensionCount: 1 });
    expect(await more()).toBe('EXTENSION_LIMIT');
    offline();
    running({ MaxHoldExtensions: 2 });
    expect(await more(pos)).toBeNull();
    running({ MaxHoldExtensions: 1 });
    expect(await more(pos)).toBe('EXTENSION_LIMIT');
    running({ ExtensionCount: 0, MaxHoldExtensions: 0 });
    expect(await more(pos)).toBe('EXTENSION_LIMIT');
  });

  test('a visitor gets only what is left of the time a session may hold seats of one show', async () => {
    // 1200 seconds in all: 700 used, the hold itself still runs 200.
    answers.held = [{ BySession: 2, ByAddress: 2, HeldSeconds: 700 }];
    expect(await more()).toBeNull();
    expect(bindOf('extendHold').seconds).toBe(300);
    ran = [];
    answers.held = [{ BySession: 2, ByAddress: 2, HeldSeconds: 950 }];
    expect(await more()).toBe('HELD_TOO_LONG');
    expect(kinds()).not.toContain('extendHold');
  });

  test('not once it ended, while a payment runs, when a seat went, or when the show stopped selling', async () => {
    running({ PaymentStartedAtUtc: new Date() });
    expect(await more()).toBe('PAYMENT_IN_PROGRESS');
    running({ PaymentStartedAtUtc: null });
    answers.extendSeats = [{ n: 1 }];
    expect(await more()).toBe('HOLD_EXPIRED');
    answers.runningHold = [];
    expect(await more()).toBe('HOLD_EXPIRED');
    ran = [];
    answers.runningHold = [{ SeatCount: 2, ExtensionCount: 0, MaxHoldExtensions: null, RunsSeconds: 200 }];
    answers.lockShow = [{ ...show({ Status: 'CLOSED' }), NowUtc: new Date() }];
    expect(await more()).not.toBeNull();
    expect(kinds()).not.toContain('extendHold');
  });
});

describe('release', () => {
  test('ends the hold first, then gives back its places and its seats, under the show lock', async () => {
    await booking.release(ctx, guest, 'P');
    expect(kinds()).toEqual([
      'findHold',
      'lockShow',
      'releaseHold',
      'returnQuota',
      'freeSeats',
      'findHold',
      'holdSeats',
    ]);
    expect(bindOf('findHold')).toMatchObject({ partnerId: null, guestSessionId: 5 });
  });
  test('one that ended already is only read; one in another cinema is 404', async () => {
    answers.releaseHold = [{ n: 0 }];
    mockDb.open = {}; // inside the transaction of an idempotent route
    await booking.release(ctx, guest, 'P');
    expect(kinds()).not.toContain('returnQuota');
    expect(kinds()).not.toContain('freeSeats');
    await expect(booking.release(ctx, { ...pos, cinemaIds: [3] }, 'P')).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('seat map', () => {
  test('layout: seats as short rows, the special ones apart', async () => {
    expect(await booking.showLayout(ctx, guest, 3)).toEqual({
      showId: 3,
      layoutId: 9,
      grid: { rows: 1, cols: 2 },
      categories: [{ id: 1, name: 'Gold', colorHex: '#FFAA00', iconSha256: null }],
      seats: [
        [11, 0, 0, 0, 'A11'],
        [12, 1, 0, 0, 'A12'],
      ],
      seatTypes: { 12: 'COUPLE' },
      couples: { 12: 1 },
    });
  });
  test('status: letters, prices, and what the quota still allows', async () => {
    answers.categories = [
      category({ LimitSeats: 2, UsedSeats: 2 }),
      category({ SeatCategoryId: 2, OpensAtUtc: OPENED, NotOpenYet: 1 }),
    ];
    expect(await booking.showStatus(ctx, guest, 3)).toEqual({
      showId: 3,
      layoutId: 9,
      onSale: true,
      seats: 'AT',
      categories: [
        { seatCategoryId: 1, pricePaise: 1000, opensAtUtc: null, soldOut: true },
        { seatCategoryId: 2, pricePaise: 1000, opensAtUtc: OPENED.toISOString(), soldOut: false },
      ],
    });
    expect(bindOf('status')).toMatchObject({ online: 1, showBroken: 0 });
    ran = [];
    offline();
    await booking.showStatus(ctx, pos, 3);
    expect(ran).not.toContain('expiredQuota');
    expect(bindOf('status')).toMatchObject({ online: 0, showBroken: 1 });
  });
  test('taken off sale between two reads: 404, never an empty or broken map', async () => {
    answers.status = [{ LayoutId: null, Seats: null }];
    await expect(booking.showStatus(ctx, guest, 3)).rejects.toMatchObject({ status: 404 });
    answers.layoutCategories = [];
    await expect(booking.showLayout(ctx, guest, 3)).rejects.toMatchObject({ status: 404 });
    expect(bindOf('layoutSeats').layoutId).toBe(9);
  });
  test('one full booking always fits an address, whatever the two settings say', () => {
    const settings = { MAX_SEATS_PER_BOOKING: 50, MAX_HELD_SEATS_PER_ADDRESS: 40 };
    expect(limitsOf(settings, 600)).toMatchObject({ perSession: 50, perAddress: 50 });
  });
  test('a show this channel does not sell, or one that is over, is 404', async () => {
    mockDb.models.Show.findOne.mockResolvedValueOnce(show({ EndsAtUtc: inHours(-1) }));
    await expect(booking.showStatus(ctx, guest, 3)).rejects.toMatchObject({ status: 404 });
    answers.channel = [{ ...answers.channel[0], FilmRefused: 1 }];
    await expect(booking.showLayout(ctx, guest, 3)).rejects.toMatchObject({ status: 404 });
  });
});
