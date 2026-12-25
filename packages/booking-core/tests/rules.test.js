'use strict';
// The parts of a hold that need no database: what may be asked, what changes on a quota, when a show sells.
const { sellsTickets, maySellFilm } = require('@cbp/common/salesChannels');
const { ownerOf, mayUseCinema } = require('../src/seller');
const { sortedIds, assertWholeCouples } = require('../src/quote');
const { quotaChanges, seatRow } = require('../src/claim');
const { saleProblem } = require('../src/showRules');
const { holdView } = require('../src/holdView');
const { MAX_SEATS_AT_BOX_OFFICE } = require('../src/settings');

test('a channel sells a film when it is active, sells tickets and the film is not refused on it', () => {
  const channel = { IsActive: true, AllowedModules: '["TICKETING","FNB"]' };
  expect(sellsTickets(channel)).toBe(true);
  expect(maySellFilm(channel, false)).toBe(true);
  expect(maySellFilm(channel, true)).toBe(false);
  expect(sellsTickets({ ...channel, IsActive: false })).toBe(false);
  expect(sellsTickets({ ...channel, AllowedModules: '["FNB"]' })).toBe(false);
});

test('a seller is exactly one buyer on a known side, and sees no cinema unless told', () => {
  expect(ownerOf({ side: 'POS', partnerId: 3 })).toEqual({ partnerId: 3, guestSessionId: null });
  expect(ownerOf({ side: 'ONLINE', guestSessionId: 4 })).toEqual({ partnerId: null, guestSessionId: 4 });
  expect(() => ownerOf({ side: 'ONLINE' })).toThrow(/either/);
  expect(() => ownerOf({ side: 'ONLINE', partnerId: 1, guestSessionId: 1 })).toThrow(/either/);
  expect(() => ownerOf({ side: 'toString', partnerId: 1 })).toThrow(/side/);
  const ctx = { tenantId: 1, cinemaIds: null };
  expect(mayUseCinema(ctx, { cinemaIds: null }, 5)).toBe(true);
  expect(mayUseCinema(ctx, { cinemaIds: [5] }, 5)).toBe(true);
  expect(mayUseCinema(ctx, { cinemaIds: [6] }, 5)).toBe(false);
  // Missing is not "every cinema", even when the context itself is unrestricted.
  expect(mayUseCinema(ctx, {}, 5)).toBe(false);
});

test('seat ids: sorted by number, different, not too many', () => {
  expect(sortedIds([10, 9, '2'], 3)).toEqual([2, 9, 10]);
  for (const bad of [[], [1, 1], [1, '1'], [0], [1.5], ['x'], [1, 2, 3, 4]])
    expect(() => sortedIds(bad, 3)).toThrow('Request validation failed.');
});

test('couple seats: whole groups only', () => {
  const seat = (Label, CoupleGroup, GroupSeats) => ({ Label, CoupleGroup, GroupSeats });
  expect(() => assertWholeCouples([seat('A1', null, 0), seat('A2', 1, 2), seat('A3', 1, 2)])).not.toThrow();
  let details;
  try {
    assertWholeCouples([seat('A2', 1, 2), seat('A3', 1, 2), seat('A5', 2, 2)]);
  } catch (err) {
    ({ details } = err);
  }
  expect(details).toEqual({ reason: 'COUPLE_SEATS', seats: ['A5'] });
});

test('quota: one change per row, the new places less the old ones, in category order', () => {
  const place = (SeatCategoryId, Seats, SalesChannelId = 1) => ({ SeatCategoryId, SalesChannelId, Seats });
  expect(quotaChanges([place(10, 2), place(9, 1)], [])).toEqual([
    { SeatCategoryId: 9, SalesChannelId: 1, Change: 1 },
    { SeatCategoryId: 10, SalesChannelId: 1, Change: 2 },
  ]);
  expect(quotaChanges([place(9, 2)], [place(9, 2)])).toEqual([]);
  // The earlier hold may have been on another channel of the company.
  expect(quotaChanges([place(9, 2)], [place(9, 3, 2), place(8, 1)])).toEqual([
    { SeatCategoryId: 8, SalesChannelId: 1, Change: -1 },
    { SeatCategoryId: 9, SalesChannelId: 1, Change: 2 },
    { SeatCategoryId: 9, SalesChannelId: 2, Change: -3 },
  ]);
});

describe('the amounts of a seat', () => {
  const tax = {
    provider: 'PROCEDURE',
    sellingPricePaise: 1000,
    components: [
      { code: 'CGST', amountPaise: 70 },
      { code: 'LBET', amountPaise: 30 },
    ],
    netTicketPaise: 900,
    roundingPaise: 1,
    taxableBasePaise: 860,
    rebatePaise: 100,
    receivablePaise: 900,
  };
  const seat = { seatId: 1, label: 'A1', seatCategoryId: 2, tax };

  test('are stored as the tax provider gave them, a missing part as 0', () => {
    expect(seatRow(seat)).toEqual({
      SeatId: 1,
      SeatLabel: 'A1',
      SeatCategoryId: 2,
      PricePaise: 1000,
      CgstPaise: 70,
      SgstPaise: 0,
      ServiceChargePaise: 0,
      TmcPaise: 0,
      CessPaise: 0,
      LbetPaise: 30,
      NetPaise: 900,
      RoundingPaise: 1,
      TaxableBasePaise: 860,
      RebatePaise: 100,
      PayablePaise: 900,
      TaxProvider: 'PROCEDURE',
    });
  });
  test('a part nobody knows stops the hold instead of vanishing', () => {
    const components = [{ code: 'NEW_TAX', amountPaise: 1 }];
    expect(() => seatRow({ ...seat, tax: { ...tax, components } })).toThrow(/NEW_TAX/);
  });
  test('leave as numbers, and a hold that ran out is expired before it is swept', () => {
    const text = Object.fromEntries(
      Object.entries(seatRow(seat)).map(([k, v]) => [k, /Paise$|SeatId/.test(k) ? String(v) : v]),
    );
    const hold = {
      PublicId: 'x',
      ShowId: 4,
      Status: 'ACTIVE',
      ExpiresAtUtc: new Date('2027-01-01T00:00:00Z'),
      TotalPaise: '900',
    };
    const view = holdView(hold, [{ ...text, Category: 'Gold' }]);
    expect(view).toMatchObject({
      status: 'ACTIVE',
      totalPaise: 900,
      expiresAtUtc: '2027-01-01T00:00:00.000Z',
    });
    expect(view.seats[0]).toMatchObject({
      seatId: 1,
      payablePaise: 900,
      breakup: { netPaise: 900, lbetPaise: 30 },
    });
    expect(holdView({ ...hold, RanOut: 1 }, []).status).toBe('EXPIRED');
  });
});

test('the largest hold of a box office fits the answer an Idempotency-Key keeps (64 KB)', () => {
  const parts = ['Price', 'Rebate', 'Payable', 'Net', 'Cgst', 'Sgst', 'ServiceCharge', 'Tmc', 'Cess', 'Lbet'];
  const row = {
    SeatId: 1234567,
    SeatLabel: 'AA100',
    SeatCategoryId: 12345,
    Category: 'Premium Recliner Couple Lounge',
    ...Object.fromEntries(parts.map((p) => [`${p}Paise`, 123456])),
  };
  const hold = {
    PublicId: 'x'.repeat(36),
    ShowId: 1,
    Status: 'ACTIVE',
    ExpiresAtUtc: new Date(),
    TotalPaise: 1,
  };
  const answer = JSON.stringify(holdView(hold, Array(MAX_SEATS_AT_BOX_OFFICE).fill(row)));
  expect(answer).toContain('"lbetPaise":123456');
  expect(Buffer.byteLength(answer)).toBeLessThan(64 * 1024);
});

test('when a show sells: the last online moment is exactly the closing time, the box office goes on', () => {
  const at = (hhmm) => new Date(`2027-01-01T${hhmm}:00Z`);
  const show = {
    Status: 'OPEN',
    StartsAtUtc: at('10:00'),
    EndsAtUtc: at('12:00'),
    BookingOpensAtUtc: at('08:00'),
    BookingClosesMinutes: -10,
  };
  expect(saleProblem(show, 'ONLINE', at('07:59'))).toMatch(/not opened/);
  expect(saleProblem(show, 'ONLINE', at('08:00'))).toBeNull();
  expect(saleProblem(show, 'ONLINE', at('09:49'))).toBeNull();
  expect(saleProblem(show, 'ONLINE', at('09:50'))).toMatch(/closed/);
  // After the start (D126), and never after the end.
  const late = (minutes) => ({ ...show, BookingClosesMinutes: minutes });
  expect(saleProblem(late(60), 'ONLINE', at('10:59'))).toBeNull();
  expect(saleProblem(late(60), 'ONLINE', at('11:00'))).toMatch(/closed/);
  expect(saleProblem(late(0), 'ONLINE', at('10:00'))).toMatch(/closed/);
  expect(saleProblem(late(1440), 'ONLINE', at('12:00'))).toMatch(/not on sale/);
  expect(saleProblem(show, 'POS', at('10:15'))).toBeNull();
  expect(saleProblem(show, 'POS', at('12:00'))).toMatch(/not on sale/);
  expect(saleProblem({ ...show, Status: 'CLOSED' }, 'POS', at('09:00'))).toMatch(/not on sale/);
});
