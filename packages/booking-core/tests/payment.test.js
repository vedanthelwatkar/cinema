'use strict';
// The steps of starting to pay and what each answer leads to, without a database. What the statements do is tested on
// SQL Server in payment.int.test.js.
jest.mock('@cbp/db', () => ({
  ...jest.requireActual('@cbp/db'),
  withTransaction: jest.fn(),
  withDetachedTransaction: jest.fn(),
  withDeadlockRetry: jest.fn(),
}));
jest.mock('../src/query', () => ({ rows: jest.fn(), count: jest.fn() }));
jest.mock('../src/showRules', () => ({ lockShow: jest.fn() }));
jest.mock('../src/hoarding', () => ({ lockBuyer: jest.fn() }));
jest.mock('../src/holdView', () => ({ findHold: jest.fn() }));
jest.mock('../src/settle', () => ({ settle: jest.fn() }));
jest.mock('../src/confirm', () => ({ ...jest.requireActual('../src/confirm'), confirm: jest.fn() }));

const db = require('@cbp/db');
const { logger } = require('@cbp/common/logger');
const { ServiceBusyError } = require('@cbp/common/errors');
const query = require('../src/query');
const { lockShow } = require('../src/showRules');
const { lockBuyer } = require('../src/hoarding');
const { findHold } = require('../src/holdView');
const { settle } = require('../src/settle');
const { confirm, NoBookingError } = require('../src/confirm');
const { GatewayError } = require('../src/payments/gatewayError');
const { createPayments, assertPaymentTimes } = require('../src/payment');

const STEPS = [
  ['hold', 'AS IsWhole'],
  ['booking', 'FROM dbo.Booking '],
  ['details', 'UPDATE dbo.SeatHold SET CustomerName'],
  ['live', 'AS IsOver'],
  ['account', 'FROM dbo.Cinema ci'],
  ['starts', "h.Status <> 'CONVERTED'"],
  ['extendHold', 'UPDATE dbo.SeatHold'],
  ['extendSeats', 'UPDATE ss SET HoldExpiresAtUtc'],
  ['insert', 'INSERT INTO dbo.Payment'],
  ['request', 'SET OrderRequestedAtUtc'],
  ['find', 'AS IsPayable'],
  ['mayAsk', 'SET LastCheckedAtUtc'],
  ['limit', 'SELECT PerCustomerLimit'],
  ['lockUses', 'sp_getapplock'],
  ['uses', 'CustomerMobile = $mobile AND Id <>'],
];
const env = {
  OUTBOUND_TIMEOUT_MS: 10000,
  PAYMENT_ENVIRONMENT: 'SANDBOX',
  PAYMENT_WINDOW_SECONDS: 1680,
  PAYMENT_SETTLE_SECONDS: 600,
};
const ctx = { tenantId: 1 };
const seller = { side: 'ONLINE', guestSessionId: 9, cinemaIds: null };
const inMinutes = (n) => new Date(Date.now() + n * 60e3);
const gateway = {
  minOrderSeconds: 900,
  settleSeconds: 600,
  createOrder: jest.fn(),
  fetchOrderStatus: jest.fn(),
};
const gateways = { of: () => gateway };
const secrets = { credentials: () => ({ appId: 'a', secretKey: 's' }) };
const { startPayment, getPayment } = createPayments({ gateways, secrets, env });

let steps;
let binds;
let answers;
let inTransaction;
const start = (as = seller) =>
  startPayment(
    ctx,
    as,
    'hold-id',
    { name: 'A', mobile: '9' },
    {
      returnUrlOf: (id) => `u/${id}`,
      notifyUrlOf: () => null,
    },
  );
const refused = (promise) =>
  promise.then(
    () => null,
    (e) => [e.code, e.details?.reason],
  );

beforeEach(() => {
  jest.clearAllMocks();
  steps = [];
  binds = {};
  inTransaction = false;
  const payment = {
    Id: 7,
    PublicId: 'PAY',
    Currency: 'INR',
    AmountPaise: '100',
    OrderExpiresAtUtc: inMinutes(16),
  };
  answers = {
    hold: { Status: 'ACTIVE', IsRunning: 1, IsWhole: 1, SeatCount: 2 },
    live: null,
    account: { Id: 70, Provider: 'CASHFREE', Environment: 'SANDBOX', AccountPublicId: 'ACC' },
    starts: 0,
    extendHold: 1,
    extendSeats: 2,
    insert: payment,
    request: 1,
    mayAsk: 1,
    find: {
      ...payment,
      Status: 'PENDING',
      Environment: 'SANDBOX',
      IsPayable: 1,
      Provider: 'CASHFREE',
      AccountPublicId: 'ACC',
    },
  };
  const step = (sql, bind) => {
    const [name] = STEPS.find(([, part]) => sql.includes(part));
    steps.push(name);
    binds[name] = bind;
    return answers[name];
  };
  query.rows.mockImplementation(async (sql, bind) => [step(sql, bind)].filter(Boolean));
  query.count.mockImplementation(async (sql, bind) => step(sql, bind));
  const transaction = async (_, fn) => {
    inTransaction = true;
    try {
      return await fn();
    } finally {
      inTransaction = false;
    }
  };
  db.withTransaction.mockImplementation(transaction);
  db.withDetachedTransaction.mockImplementation(transaction);
  db.withDeadlockRetry.mockImplementation((fn) => fn());
  findHold.mockResolvedValue({ Id: 3, ShowId: 2, CinemaId: 4 });
  lockShow.mockImplementation(async () => {
    steps.push('show');
    return { Status: 'OPEN', NowUtc: new Date(), EndsAtUtc: inMinutes(200) };
  });
  lockBuyer.mockImplementation(async () => steps.push('buyer'));
  const outside = (name, answer) => async () => {
    expect(inTransaction).toBe(false);
    steps.push(name);
    return answer;
  };
  gateway.createOrder.mockImplementation(outside('createOrder', { gatewayOrderId: 'pay' }));
  gateway.fetchOrderStatus.mockImplementation(outside('ask', { status: 'NOT_FOUND', captures: [] }));
  settle.mockImplementation(outside('settle', { status: 'PENDING' }));
  jest.spyOn(logger, 'warn').mockReturnValue(logger);
  jest.spyOn(logger, 'error').mockReturnValue(logger);
});
afterAll(() => jest.restoreAllMocks());

describe('starting to pay', () => {
  test('show, buyer, hold, payment; and the gateway only after the transaction', async () => {
    expect(await start()).toEqual({ paymentId: 'PAY', bookingId: null });
    expect(steps).toEqual([
      ...['show', 'buyer', 'hold', 'live', 'starts', 'account', 'extendHold', 'extendSeats', 'insert'],
      ...['createOrder', 'settle'],
    ]);
    expect(binds.insert).toMatchObject({ accountId: 70, minSeconds: 930, settleSeconds: 600 });
    expect(gateway.createOrder.mock.calls[0][0]).toMatchObject({
      amountPaise: 100,
      receipt: 'PAY',
      returnUrl: 'u/pay',
      customer: { id: 'hold-id', name: 'A', mobile: '9' },
    });
    expect(settle.mock.calls[0]).toEqual([
      ctx,
      7,
      { status: 'PENDING', gatewayOrderId: 'pay', captures: [] },
    ]);
  });

  test('a hold that is paid already answers with its booking', async () => {
    answers.hold = { Status: 'CONVERTED' };
    answers.booking = { PublicId: 'B' };
    expect(await start()).toEqual({ paymentId: null, bookingId: 'B' });
    expect(gateway.createOrder).not.toHaveBeenCalled();
  });

  test.each([
    ['the hold ran out', { hold: { Status: 'ACTIVE', IsRunning: 0, IsWhole: 1 } }, 'HOLD_EXPIRED', undefined],
    ['a seat is gone', { hold: { Status: 'ACTIVE', IsRunning: 1, IsWhole: 0 } }, 'HOLD_EXPIRED', undefined],
    ['it ran out while we worked', { extendHold: 0 }, 'HOLD_EXPIRED', undefined],
    ['not every seat was held longer', { extendSeats: 1 }, 'HOLD_EXPIRED', undefined],
    ['too little time for an order', { insert: null }, 'HOLD_EXPIRED', undefined],
    ['started too often', { starts: 2 }, 'CONFLICT', 'HELD_TOO_LONG'],
    ['no account', { account: null }, 'SERVICE_BUSY', 'NO_PAYMENT_ACCOUNT'],
  ])('%s: refused, and no order', async (_, changed, code, reason) => {
    Object.assign(answers, changed);
    expect(await refused(start())).toEqual([code, reason]);
    expect(gateway.createOrder).not.toHaveBeenCalled();
  });

  test('a cancelled show and one that is nearly over are refused; a closed one is not', async () => {
    const show = (Status, minutes) =>
      lockShow.mockResolvedValueOnce({ Status, NowUtc: new Date(), EndsAtUtc: inMinutes(minutes) });
    show('CANCELLED', 200);
    expect(await refused(start())).toEqual(['SHOW_NOT_OPEN', undefined]);
    show('OPEN', 25);
    expect(await refused(start())).toEqual(['SHOW_NOT_OPEN', undefined]);
    show('CLOSED', 200);
    expect(await refused(start())).toBeNull();
  });

  test('refused by the gateway: the seats are free at once and the guest hears why; when it is away nothing ends', async () => {
    gateway.createOrder.mockRejectedValueOnce(new GatewayError('no'));
    settle.mockResolvedValueOnce({ status: 'FAILED' });
    expect(await refused(start())).toEqual(['UNPROCESSABLE', 'PAYMENT_REFUSED']);
    expect(settle.mock.calls).toEqual([[ctx, 7, { status: 'CLOSED', captures: [], neverMade: true }]]);
    settle.mockClear();
    gateway.createOrder.mockRejectedValueOnce(new ServiceBusyError('away', { reason: 'GATEWAY' }));
    expect(await refused(start())).toEqual(['SERVICE_BUSY', 'GATEWAY']);
    expect(settle).not.toHaveBeenCalled();
  });

  describe('with a voucher', () => {
    beforeEach(() => {
      Object.assign(answers.hold, {
        VoucherId: 5,
        TotalPaise: '300',
        DiscountPaise: '100',
        CustomerMobile: null,
      });
      Object.assign(answers, { limit: { PerCustomerLimit: 1 }, lockUses: 0, uses: 0, details: 1 });
      confirm.mockResolvedValue({ publicId: 'B', created: true });
    });

    test('the mobile number is checked under its lock, before it is stored; unlimited needs no lock', async () => {
      expect(await refused(start())).toBeNull();
      expect(steps.slice(2, 8)).toEqual(['hold', 'live', 'limit', 'lockUses', 'uses', 'starts']);
      expect(binds.uses).toMatchObject({ voucherId: 5, mobile: '9', holdId: 3 });
      steps = [];
      answers.limit = { PerCustomerLimit: null };
      await start();
      expect(steps).not.toContain('lockUses');
    });

    test('used too often with this number: refused, nothing is stored; too many at once: try again', async () => {
      answers.uses = 1;
      expect(await refused(start())).toEqual(['VOUCHER_INVALID', 'CUSTOMER_LIMIT']);
      answers.lockUses = -1;
      expect(await refused(start())).toEqual(['SERVICE_BUSY', 'VOUCHER_IN_USE']);
      expect(steps).not.toContain('extendHold');
      expect(confirm).not.toHaveBeenCalled();
    });

    test('the number that was checked before is not checked again, nor one whose money is there', async () => {
      answers.hold.CustomerMobile = '9';
      await start();
      answers.hold.CustomerMobile = '8';
      answers.live = { ...answers.insert, Environment: 'SANDBOX', CaptureSeenAtUtc: new Date() };
      await start();
      expect(steps).not.toContain('limit');
    });

    test('for the whole price: the ticket at once, without account, payment or gateway', async () => {
      answers.hold.DiscountPaise = '300';
      answers.account = null;
      expect(await start()).toEqual({ paymentId: null, bookingId: 'B' });
      expect(steps).toEqual(['show', 'buyer', 'hold', 'live', 'limit', 'lockUses', 'uses', 'details']);
      expect(confirm.mock.calls).toEqual([[ctx, 3]]);
      confirm.mockRejectedValueOnce(new NoBookingError('SEATS_LOST'));
      expect(await refused(start())).toEqual(['HOLD_EXPIRED', undefined]);
    });
  });

  test('the number of starts is counted for guests, not for partners', async () => {
    await start({ side: 'POS', partnerId: 5, cinemaIds: null });
    expect(steps).not.toContain('starts');
  });
});

describe('a payment that runs already', () => {
  const account = {
    Provider: 'CASHFREE',
    Environment: 'SANDBOX',
    IsActive: true,
    AccountPublicId: 'ACC',
  };
  const live = (extra) => (answers.live = { ...answers.insert, ...account, Status: 'PENDING', ...extra });

  test('goes on without another order; one that has just ended is checked first', async () => {
    live();
    expect(await start()).toEqual({ paymentId: 'PAY', bookingId: null });
    expect(binds.details).toMatchObject({ name: 'A', mobile: '9', email: null });
    steps = [];
    live({ IsOver: 1, CaptureSeenAtUtc: new Date() });
    expect(await start()).toEqual({ paymentId: 'PAY', bookingId: null });
    expect(steps).not.toContain('details');
    live({ IsOver: 1 });
    expect(await refused(start())).toEqual(['SERVICE_BUSY', 'PAYMENT_IN_PROGRESS']);
    expect(steps).not.toContain('extendHold');
    expect(gateway.createOrder).not.toHaveBeenCalled();
  });

  test('without an order yet: one request at a time makes it, and asks first whether it is there', async () => {
    live({ Status: 'CREATED' });
    answers.request = 0;
    expect(await refused(start())).toEqual(['SERVICE_BUSY', 'PAYMENT_IN_PROGRESS']);
    answers.request = 1;
    steps = [];
    await start();
    expect(steps.slice(-4)).toEqual(['request', 'ask', 'createOrder', 'settle']);
    expect(binds.request.busySeconds).toBe(25);
    // It had arrived.
    gateway.fetchOrderStatus.mockResolvedValueOnce({ status: 'PENDING', captures: [] });
    steps = [];
    await start();
    expect(steps.slice(-2)).toEqual(['request', 'settle']);
    // It ended meanwhile.
    gateway.fetchOrderStatus.mockResolvedValueOnce({ status: 'CLOSED', captures: [] });
    settle.mockResolvedValueOnce({ status: 'EXPIRED' });
    expect(await refused(start())).toEqual(['HOLD_EXPIRED', undefined]);
  });

  test.each([
    ['too little time is left', { OrderExpiresAtUtc: inMinutes(15) }],
    ['its account was taken out of use', { IsActive: false }],
  ])('without an order, and %s: closed, so the seats are free when the guest hears it', async (_, extra) => {
    live({ Status: 'CREATED', ...extra });
    settle.mockClear();
    settle.mockResolvedValueOnce({ status: 'EXPIRED' });
    expect(await refused(start())).toEqual(['HOLD_EXPIRED', undefined]);
    expect(settle.mock.calls).toEqual([[ctx, 7, { status: 'CLOSED', captures: [], neverMade: true }]]);
    expect(gateway.createOrder).not.toHaveBeenCalled();
  });

  test('giving up while another request has just made the order: its payment goes on', async () => {
    live({ Status: 'CREATED', OrderExpiresAtUtc: inMinutes(15) });
    settle.mockResolvedValueOnce({ status: 'PENDING' });
    expect(await start()).toEqual({ paymentId: 'PAY', bookingId: null });
    live({ Status: 'CREATED' });
    gateway.createOrder.mockRejectedValueOnce(new GatewayError('no', { status: 400 }));
    settle.mockResolvedValueOnce({ status: 'PENDING' });
    expect(await start()).toEqual({ paymentId: 'PAY', bookingId: null });
  });

  test('of another environment: never touched', async () => {
    live({ Status: 'CREATED', Environment: 'PRODUCTION' });
    expect(await refused(start())).toEqual(['SERVICE_BUSY', 'NO_PAYMENT_ACCOUNT']);
    expect(steps).not.toContain('ask');
  });
});

describe('how a payment stands', () => {
  const read = () => getPayment(ctx, seller, 'PAY');

  test.each([
    ['WAITING', { Status: 'CREATED' }],
    ['WAITING', { Status: 'PENDING' }],
    ['PROCESSING', { Status: 'PENDING', CaptureSeenAtUtc: new Date() }],
    ['PROCESSING', { Status: 'EXPIRED', CaptureSeenAtUtc: new Date() }],
    ['BOOKED', { Status: 'CAPTURED', Outcome: 'BOOKED', CaptureSeenAtUtc: new Date() }],
    ['REFUND_DUE', { Status: 'CAPTURED', Outcome: 'REFUND_DUE', CaptureSeenAtUtc: new Date() }],
    ['ENDED', { Status: 'EXPIRED' }],
    ['ENDED', { Status: 'FAILED' }],
  ])('%s', async (state, stored) => {
    Object.assign(answers.find, stored);
    expect((await read()).state).toBe(state);
    expect(steps.includes('ask')).toBe(state === 'WAITING' || state === 'PROCESSING');
  });

  test('the checkout only when the gateway was asked just now and it can still be paid', async () => {
    const checkoutPayload = { paymentSessionId: 's', mode: 'sandbox' };
    gateway.fetchOrderStatus.mockResolvedValue({ status: 'PENDING', captures: [], checkoutPayload });
    expect((await read()).checkout).toEqual({ provider: 'CASHFREE', ...checkoutPayload });
    answers.find.IsPayable = 0;
    expect((await read()).checkout).toBeNull();
    answers.find.IsPayable = 1;
    answers.mayAsk = 0;
    gateway.fetchOrderStatus.mockClear();
    expect((await read()).checkout).toBeNull();
    answers.find.Environment = 'PRODUCTION';
    answers.mayAsk = 1;
    await read();
    expect(gateway.fetchOrderStatus).not.toHaveBeenCalled();
  });

  test('many waiting customers of one account: a minute has room for new checkouts longer than for old ones', async () => {
    const one = createPayments({ gateways, secrets, env });
    const ask = async (LastCheckedAtUtc, times) => {
      Object.assign(answers.find, { AccountPublicId: 'busy', LastCheckedAtUtc });
      gateway.fetchOrderStatus.mockClear();
      for (let i = 0; i < times; i += 1) await one.getPayment(ctx, seller, 'PAY');
      return gateway.fetchOrderStatus.mock.calls.length;
    };
    expect(await ask(new Date(), 210)).toBe(200);
    expect(await ask(null, 110)).toBe(100);
    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61e3);
    expect(await ask(new Date(), 5)).toBe(5);
    later.mockRestore();
  });

  test('one address gets half of an account’s questions; first ones aren’t held against it', async () => {
    const one = createPayments({ gateways, secrets, env });
    const ask = async (address, LastCheckedAtUtc, times) => {
      Object.assign(answers.find, { AccountPublicId: 'crowded', LastCheckedAtUtc });
      gateway.fetchOrderStatus.mockClear();
      for (let i = 0; i < times; i += 1) await one.getPayment(ctx, seller, 'PAY', address);
      return gateway.fetchOrderStatus.mock.calls.length;
    };
    expect(await ask('a', new Date(), 120)).toBe(100);
    expect(await ask('b', new Date(), 20)).toBe(20);
    expect(await ask('a', null, 5)).toBe(5);
  });

  test('a gateway that does not answer changes nothing; one that answers nonsense is loud', async () => {
    gateway.fetchOrderStatus.mockRejectedValueOnce(new ServiceBusyError('away', {}));
    expect(await read()).toMatchObject({ state: 'WAITING', checkout: null, amountPaise: 100 });
    expect([logger.warn.mock.calls.length, logger.error.mock.calls.length]).toEqual([1, 0]);
    gateway.fetchOrderStatus.mockRejectedValueOnce(new Error('nonsense'));
    await read();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  test('nobody else’s, and none of a cinema the seller may not use', async () => {
    answers.find = null;
    expect(await refused(read())).toEqual(['NOT_FOUND', undefined]);
  });
});

test('payment times that no order would fit in stop the service at its start', () => {
  const check = (settleSeconds, windowSeconds) => () =>
    assertPaymentTimes(
      { ...env, PAYMENT_SETTLE_SECONDS: settleSeconds, PAYMENT_WINDOW_SECONDS: windowSeconds },
      gateways,
    );
  expect(check(600, 1680)).not.toThrow();
  expect(check(599, 1680)).toThrow(/PAYMENT_SETTLE_SECONDS/);
  // 900 for the shortest order, 30 for the call, twice 25 to ask for a lost order again.
  expect(check(600, 1580)).not.toThrow();
  expect(check(600, 1579)).toThrow(/PAYMENT_WINDOW_SECONDS/);
});
