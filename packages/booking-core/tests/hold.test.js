'use strict';
// The order and the retries of a hold, without a database: each reason to try again is allowed once.
jest.mock('@cbp/db', () => {
  class UniqueConstraintError extends Error {}
  return {
    UniqueConstraintError,
    withTransaction: jest.fn((ctx, fn) => fn()),
    withDeadlockRetry: jest.fn((fn) => fn()),
    currentTransaction: () => ({}),
    getSequelize: jest.fn(),
    QueryTypes: { SELECT: 'SELECT' },
  };
});

const db = require('@cbp/db');
const { createHold } = require('../src/hold');
const { createBooking, endExpiredHolds } = require('../src');
const { QuoteChangedError, QuotaFullError, SeatsTakenError } = require('../src/claim');

const ctx = { tenantId: 1 };
const seller = { side: 'ONLINE', salesChannelId: 1, guestSessionId: 5, cinemaIds: null };
const input = { showId: 3, seatIds: [1] };
const quoted = { showId: 3, seats: [{ seatId: 1 }] };
let quote;
let answers;
const claim = jest.fn(async () => {
  const next = answers.shift();
  if (next instanceof Error) throw next;
  return next;
});
const query = jest.fn();
const hold = (...args) => createHold({ quote, claim })(ctx, seller, input, ...args);
const ownHold = () => {
  const err = new db.UniqueConstraintError('Validation error');
  err.parent = new Error("duplicate key … 'UQ_SeatHold_TenantId_ShowId_GuestSessionId_Active'");
  return err;
};

beforeEach(() => {
  quote = jest.fn(async () => quoted);
  claim.mockClear();
  query.mockReset();
  db.getSequelize.mockReturnValue({ query });
  db.withTransaction.mockImplementation((c, fn) => fn());
  db.withDeadlockRetry.mockImplementation((fn) => fn());
  claim.mockImplementation(async () => {
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  });
});

test('one quote, then the claim in the transaction the caller opens, inside the deadlock retry', async () => {
  answers = ['HOLD'];
  const order = [];
  db.withDeadlockRetry.mockImplementation((fn) => (order.push('retry'), fn()));
  quote.mockImplementation(async () => (order.push('quote'), quoted));
  const inTransaction = (fn) => (order.push('transaction'), fn());
  expect(await hold(inTransaction)).toBe('HOLD');
  expect(order).toEqual(['quote', 'retry', 'transaction']);
  expect(claim).toHaveBeenCalledWith(ctx, seller, quoted);
});

test('a changed price is quoted again once', async () => {
  answers = [new QuoteChangedError(), 'HOLD'];
  expect(await hold()).toBe('HOLD');
  expect(quote).toHaveBeenCalledTimes(2);
  answers = [new QuoteChangedError(), new QuoteChangedError()];
  await expect(hold()).rejects.toMatchObject({ code: 'PRICE_MISMATCH' });
});

test('a full quota is tried again once, after ending the holds that ran out', async () => {
  query.mockResolvedValueOnce([{ expired: 1 }]);
  answers = [new QuotaFullError(), 'HOLD'];
  expect(await hold()).toBe('HOLD');
  expect(query.mock.calls[0][1].bind).toEqual({ showId: 3, tenantId: 1, batch: 500 });
  // Somebody else ended them at the same moment.
  query.mockResolvedValueOnce([{ expired: 0 }]);
  answers = [new QuotaFullError(), 'HOLD'];
  expect(await hold()).toBe('HOLD');
  query.mockResolvedValueOnce([{ expired: 1 }]);
  answers = [new QuotaFullError(), new QuotaFullError(), 'NEVER'];
  await expect(hold()).rejects.toMatchObject({ details: { reason: 'QUOTA' } });
});

test('more expired holds than one batch are all ended before the second try, each batch on its own', async () => {
  db.withTransaction.mockClear();
  for (const expired of [500, 500, 10]) query.mockResolvedValueOnce([{ expired }]);
  answers = [new QuotaFullError(), 'HOLD'];
  expect(await hold(async (fn) => fn())).toBe('HOLD');
  expect(query).toHaveBeenCalledTimes(3);
  expect(db.withTransaction).toHaveBeenCalledTimes(3);
  // Taking a show off sale runs them in the transaction it has open.
  for (const expired of [500, 3]) query.mockResolvedValueOnce([{ expired }]);
  expect(await endExpiredHolds(ctx, 3)).toBe(503);
  expect(db.withTransaction).toHaveBeenCalledTimes(3);
  await expect(endExpiredHolds(ctx, null)).rejects.toThrow('needs a show');
});

test('taken seats are named after the rollback', async () => {
  query.mockResolvedValueOnce([{ Id: '1', Label: 'A1' }]);
  answers = [new SeatsTakenError()];
  await expect(hold()).rejects.toMatchObject({
    code: 'SEATS_UNAVAILABLE',
    details: { seats: [{ seatId: 1, label: 'A1' }] },
  });
});

test("losing to one's own other holds runs again, three times at most; any other clash is an error", async () => {
  answers = [ownHold(), ownHold(), ownHold(), 'HOLD'];
  expect(await hold()).toBe('HOLD');
  answers = [ownHold(), ownHold(), ownHold(), ownHold(), 'NEVER'];
  await expect(hold()).rejects.toMatchObject({ status: 503, details: { reason: 'HOLD_IN_PROGRESS' } });
  answers = [new db.UniqueConstraintError('another index'), 'NEVER'];
  await expect(hold()).rejects.toThrow('another index');
  answers = [new Error('broken'), 'NEVER'];
  await expect(hold()).rejects.toThrow('broken');
});

test('what the services get', () => {
  expect(Object.keys(createBooking({ procedures: { hasTax: false }, env: {} })).sort()).toEqual(
    [
      'applyVoucher',
      'claim',
      'confirm',
      'extend',
      'getBooking',
      'getHold',
      'getPayment',
      'hold',
      'listShows',
      'quote',
      'receiveWebhook',
      'release',
      'removeVoucher',
      'settle',
      'showLayout',
      'showStatus',
      'startPayment',
    ].sort(),
  );
});
