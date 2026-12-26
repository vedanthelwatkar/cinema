'use strict';
// From what the gateway says to a ticket or a refund, on real SQL Server (docs/payments.md → One capture, one outcome).
// Makes one statement fail, the one with this text in it. Before the requires: nothing moves it up.
const mockBroken = { at: [], error: null, wait: null };
jest.mock('../src/query', () => {
  const real = jest.requireActual('../src/query');
  const wrap = (fn) => async (sql, bind) => {
    if (mockBroken.at.some((text) => sql.includes(text))) {
      const { error } = mockBroken;
      await mockBroken.wait?.();
      throw error;
    }
    return fn(sql, bind);
  };
  return { rows: wrap(real.rows), count: wrap(real.count) };
});

const { randomUUID } = require('node:crypto');
const { closeDb, withTransaction, getModels } = require('@cbp/db');
const { logger } = require('@cbp/common/logger');
const { coreSetup, GOLD_PAISE } = require('./coreSetup');

const NOTE = 'SET CaptureSeenAtUtc';
const CONFIRM = 'INSERT INTO dbo.Booking (';
const DUPLICATES = 'INSERT INTO dbo.Payment';
const breakAt = (...at) => Object.assign(mockBroken, { at, error: new Error('broken') });

let t;
let web;
let config;
let show;
// Gold seats given out so far, per show.
const given = new Map();

const settle = (payment, facts, as = t.ctx) => t.booking.settle(as, payment.id, facts);
const capture = (extra) => ({
  gatewayPaymentId: randomUUID(),
  amountPaise: GOLD_PAISE,
  refundedPaise: 0,
  refundPendingPaise: 0,
  currency: 'INR',
  method: 'upi',
  capturedAtUtc: new Date().toISOString(),
  offerIds: [],
  ...extra,
});
const paid = (payment, ...captures) => ({ status: 'CLOSED', gatewayOrderId: payment.orderId, captures });
const closed = (payment) => paid(payment);

/** A hold of one gold seat, and a payment for it. */
async function start(extra = {}, onShow = null) {
  if (!onShow && (!show || given.get(show.id) === 10)) show = await t.openShow();
  const own = onShow ?? show;
  const seat = (given.get(own.id) ?? 0) + 1;
  given.set(own.id, seat);
  const label = `A${seat}`;
  const held = await t.booking.hold(t.ctx, web, { showId: own.id, seatIds: t.ids(label) });
  const [{ Id }] = await t.rows('SELECT Id FROM dbo.SeatHold WHERE TenantId = :t AND PublicId = :id', {
    id: held.id,
  });
  return { ...(await pay(Id, extra)), label, showId: own.id, held: held.id };
}
async function pay(holdId, extra = {}) {
  const orderId = randomUUID();
  const { Id } = await withTransaction(t.ctx, () =>
    getModels().Payment.create({
      TenantId: t.ctx.tenantId,
      HoldId: holdId,
      Provider: 'CASHFREE',
      PaymentGatewayConfigId: config.Id,
      Status: 'PENDING',
      GatewayOrderId: orderId,
      Currency: 'INR',
      AmountPaise: GOLD_PAISE,
      OrderExpiresAtUtc: new Date(Date.now() + 900e3),
      NextCheckAtUtc: new Date(Date.now() + 180e3),
      ...extra,
    }),
  );
  return { id: Id, orderId, holdId };
}
const change = (payment, set) =>
  t.rows(`UPDATE dbo.Payment SET ${set} WHERE TenantId = :t AND Id = :id`, { id: payment.id });
const row = async (payment) =>
  (await t.rows('SELECT * FROM dbo.Payment WHERE TenantId = :t AND Id = :id', { id: payment.id }))[0];
/** Every refund of a hold: why, for how much, and its state. */
const refunds = async (payment) =>
  (
    await t.rows(
      `SELECT p.OutcomeReason, r.AmountPaise, r.Status FROM dbo.Refund r JOIN dbo.Payment p ON p.TenantId = r.TenantId AND p.Id = r.PaymentId
        WHERE r.TenantId = :t AND p.HoldId = :holdId ORDER BY r.Id`,
      { holdId: payment.holdId },
    )
  ).map((r) => [r.OutcomeReason, Number(r.AmountPaise), r.Status]);
const bookings = async (payment) =>
  (
    await t.rows('SELECT COUNT(*) AS n FROM dbo.Booking WHERE TenantId = :t AND HoldId = :holdId', {
      holdId: payment.holdId,
    })
  )[0].n;
const seatOf = async (payment) => (await t.seatStates(payment.showId))[payment.label] ?? 'AVAILABLE';
/** Money always ends one way: a ticket and no refund for it, or no ticket and one refund per capture. */
const refunded = async (payment, ...expected) => {
  expect(await refunds(payment)).toEqual(expected);
  expect(await bookings(payment)).toBe(0);
  expect((await row(payment)).BookingId).toBeNull();
};
const seconds = (a, b) => Math.round((a - b) / 1000);

beforeAll(async () => {
  t = await coreSetup();
  web = await t.partner('ONLINE');
  config = await withTransaction(t.ctx, () =>
    getModels().PaymentGatewayConfig.create({
      TenantId: t.ctx.tenantId,
      Provider: 'CASHFREE',
      Environment: 'SANDBOX',
      MerchantId: randomUUID(),
      SecretEncrypted: 'gcm2:0a1b2c3d:c2VhbGVk',
    }),
  );
});
afterEach(() => {
  mockBroken.at = [];
  jest.restoreAllMocks();
});
afterAll(() => closeDb());

describe('a ticket', () => {
  test('for exactly the right amount; asking again changes nothing', async () => {
    const payment = await start();
    const facts = paid(payment, capture({ method: 'x'.repeat(50) }));
    const first = await settle(payment, facts);
    expect(first).toMatchObject({ status: 'CAPTURED', outcome: 'BOOKED', reason: null });
    expect(await settle(payment, facts)).toEqual(first);
    const stored = await row(payment);
    expect(stored).toMatchObject({ BookingId: first.bookingId, Method: 'x'.repeat(30), FailedTries: 0 });
    // Asked again just after the order's end.
    expect(seconds(stored.NextCheckAtUtc, stored.OrderExpiresAtUtc)).toBe(10);
    expect(await seatOf(payment)).toBe('BOOKED');
    expect([await bookings(payment), await refunds(payment)]).toEqual([1, []]);
  });

  test('from three sides at once: one booking and no refund', async () => {
    for (let i = 0; i < 5; i += 1) {
      const payment = await start();
      const facts = paid(payment, capture());
      const all = await Promise.all([1, 2, 3].map(() => settle(payment, facts)));
      expect(new Set(all.map((r) => `${r.outcome} ${r.bookingId}`)).size).toBe(1);
      expect(all[0].outcome).toBe('BOOKED');
      expect([await bookings(payment), await refunds(payment)]).toEqual([1, []]);
    }
  });

  test.each(['CREATED', 'FAILED', 'EXPIRED'])('from %s too, while the hold lives', async (Status) => {
    const payment = await start({ Status, GatewayOrderId: null });
    expect(await settle(payment, paid(payment, capture()))).toMatchObject({ outcome: 'BOOKED' });
    expect((await row(payment)).GatewayOrderId).toBe(payment.orderId);
  });

  test('its time ran out, but nobody took the seat', async () => {
    const payment = await start();
    await t.runOut(payment.held);
    expect(await settle(payment, paid(payment, capture()))).toMatchObject({ outcome: 'BOOKED' });
  });

  test('after the order’s end the next question is at 72 hours, and then none', async () => {
    const payment = await start({ OrderExpiresAtUtc: new Date(Date.now() - 1000) });
    await settle(payment, paid(payment, capture()));
    const stored = await row(payment);
    expect(seconds(stored.NextCheckAtUtc, stored.CreatedAtUtc)).toBe(72 * 3600);

    const old = await start({ OrderExpiresAtUtc: new Date(Date.now() - 1000) });
    // As after the last check: closed, and no job looks at it any more.
    await change(
      old,
      "Status = 'EXPIRED', NextCheckAtUtc = NULL, CreatedAtUtc = DATEADD(HOUR, -73, SYSUTCDATETIME())",
    );
    expect(await settle(old, paid(old, capture()))).toMatchObject({ outcome: 'BOOKED' });
    expect((await row(old)).NextCheckAtUtc).toBeNull();
  });
});

describe('no money', () => {
  test('still open: nothing changes, only an order found by its receipt is stored', async () => {
    const payment = await start({ Status: 'CREATED', GatewayOrderId: null });
    expect(await settle(payment, { status: 'PENDING', captures: [] })).toMatchObject({ status: 'CREATED' });
    const open = { status: 'PENDING', gatewayOrderId: payment.orderId, captures: [] };
    expect(await settle(payment, open)).toEqual({
      status: 'PENDING',
      outcome: null,
      reason: null,
      bookingId: null,
    });
    expect((await row(payment)).GatewayOrderId).toBe(payment.orderId);
    await change(payment, "Status = 'FAILED'");
    expect(await settle(payment, open)).toMatchObject({ status: 'FAILED' });
    expect(await seatOf(payment)).toBe(payment.held);
  });

  test('closed: the seat and the quota place come back at once; money that comes later goes back', async () => {
    const own = await t.openShow();
    await t.quota(own.id, t.gold, { limit: 5 });
    const early = await start({}, own);
    const late = await start({ OrderExpiresAtUtc: new Date(Date.now() - 1000) }, own);
    expect(await t.used(own.id, t.gold)).toBe(2);
    expect(await settle(early, closed(early))).toMatchObject({ status: 'FAILED', outcome: null });
    expect(await settle(late, closed(late))).toMatchObject({ status: 'EXPIRED', outcome: null });
    expect([await seatOf(early), await seatOf(late), await t.used(own.id, t.gold)]).toEqual([
      'AVAILABLE',
      'AVAILABLE',
      0,
    ]);
    expect(await settle(late, closed(late))).toMatchObject({ status: 'EXPIRED' });

    expect(await settle(late, paid(late, capture()))).toMatchObject({ reason: 'HOLD_ENDED' });
    await refunded(late, ['HOLD_ENDED', GOLD_PAISE, 'PENDING']);
    expect(await t.used(own.id, t.gold)).toBe(0);
  });

  test('an order the gateway doesn’t know is over only after 15 minutes', async () => {
    const payment = await start({ Status: 'CREATED', GatewayOrderId: null });
    const unknown = { status: 'NOT_FOUND', captures: [] };
    expect(await settle(payment, unknown)).toMatchObject({ status: 'CREATED' });
    expect(await seatOf(payment)).toBe(payment.held);
    await change(payment, 'CreatedAtUtc = DATEADD(MINUTE, -16, SYSUTCDATETIME())');
    expect(await settle(payment, unknown)).toMatchObject({ status: 'EXPIRED' });
    expect(await seatOf(payment)).toBe('AVAILABLE');
    // One that was there is not over because it can't be found now.
    const pending = await start({ CreatedAtUtc: new Date(Date.now() - 3600e3) });
    expect(await settle(pending, unknown)).toMatchObject({ status: 'PENDING' });
    expect(await seatOf(pending)).toBe(pending.held);
  });

  test('a close at the same moment as the money: a ticket or a refund, never both and never neither', async () => {
    for (let i = 0; i < 6; i += 1) {
      const payment = await start();
      const [, result] = await Promise.all([
        settle(payment, closed(payment)),
        settle(payment, paid(payment, capture())),
      ]);
      expect(result.status).toBe('CAPTURED');
      if (result.outcome === 'BOOKED') {
        expect([await bookings(payment), await refunds(payment)]).toEqual([1, []]);
        expect(await seatOf(payment)).toBe('BOOKED');
      } else await refunded(payment, ['HOLD_ENDED', GOLD_PAISE, 'PENDING']);
    }
  });
});

describe('money back', () => {
  test.each([
    ['too little', { amountPaise: GOLD_PAISE - 1 }],
    ['too much', { amountPaise: GOLD_PAISE + 1 }],
    ['another currency', { currency: 'USD' }],
  ])('%s: what was captured, and the seat is free', async (_, wrong) => {
    const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const payment = await start();
    const own = capture({ ...wrong, offerIds: ['offer-1'] });
    expect(await settle(payment, paid(payment, own))).toMatchObject({
      status: 'CAPTURED',
      outcome: 'REFUND_DUE',
      reason: 'AMOUNT_MISMATCH',
    });
    await refunded(payment, ['AMOUNT_MISMATCH', own.amountPaise, 'PENDING']);
    expect(await seatOf(payment)).toBe('AVAILABLE');
    expect(log).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ offerIds: ['offer-1'] }));
  });

  test('the seats are gone, the show is cancelled, or it is over', async () => {
    const lost = await start();
    await t.runOut(lost.held);
    await t.booking.hold(t.ctx, web, { showId: lost.showId, seatIds: t.ids(lost.label) });
    const taken = await seatOf(lost);
    expect(await settle(lost, paid(lost, capture()))).toMatchObject({ outcome: 'REFUND_DUE' });
    const [[why, ...rest]] = await refunds(lost);
    expect(['SEATS_LOST', 'HOLD_ENDED']).toContain(why);
    expect(rest).toEqual([GOLD_PAISE, 'PENDING']);
    // The other customer keeps it.
    expect(await seatOf(lost)).toBe(taken);

    const own = await t.openShow();
    const cancelled = await start({}, own);
    const { rowVersion } = await t.call('get', `/shows/${own.id}`);
    await t.call('post', `/shows/${own.id}/cancel`, { rowVersion, cancelBookings: true });
    await settle(cancelled, paid(cancelled, capture()));
    await refunded(cancelled, ['SHOW_CANCELLED', GOLD_PAISE, 'PENDING']);

    const past = await t.openShow();
    const over = await start({}, past);
    await t.rows(
      `UPDATE dbo.Show SET StartsAtUtc = DATEADD(HOUR, -4, SYSUTCDATETIME()), EndsAtUtc = DATEADD(MINUTE, -1, SYSUTCDATETIME())
        WHERE TenantId = :t AND Id = :id`,
      { id: past.id },
    );
    await settle(over, paid(over, capture()));
    await refunded(over, ['SHOW_OVER', GOLD_PAISE, 'PENDING']);
  });

  test('refunded in the dashboard already: no ticket, and only the rest is sent', async () => {
    const half = GOLD_PAISE / 2;
    for (const [back, expected] of [
      [{ refundedPaise: GOLD_PAISE }, [GOLD_PAISE, 'SETTLED_OUTSIDE']],
      [{ refundedPaise: half }, [half, 'PENDING']],
      [{ refundPendingPaise: GOLD_PAISE }, [GOLD_PAISE, 'PENDING']],
      [{ refundedPaise: half, refundPendingPaise: half }, [half, 'PENDING']],
    ]) {
      const payment = await start();
      expect(await settle(payment, paid(payment, capture(back)))).toMatchObject({
        reason: 'REFUNDED_OUTSIDE',
      });
      await refunded(payment, ['REFUNDED_OUTSIDE', ...expected]);
      expect(await seatOf(payment)).toBe('AVAILABLE');
    }
  });

  test('the money of a ticket goes back in the dashboard: the ticket stays, and staff hear of it', async () => {
    const payment = await start();
    const own = capture();
    await settle(payment, paid(payment, own));
    const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const again = await settle(payment, paid(payment, { ...own, refundedPaise: 100 }));
    expect(again.outcome).toBe('BOOKED');
    expect(await refunds(payment)).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

test('a refund took the money of another payment: staff hear of it', async () => {
  const payment = await start();
  const [own, second] = [capture({ capturedAtUtc: '2026-01-01T00:00:00.000Z' }), capture()];
  await settle(payment, paid(payment, own, second));
  const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
  await settle(payment, paid(payment, own, { ...second, refundedPaise: GOLD_PAISE }));
  expect(log).not.toHaveBeenCalled();
  await settle(payment, paid(payment, own, { ...second, refundedPaise: 2 * GOLD_PAISE }));
  expect(log).toHaveBeenCalledWith('an order gave back more than it owed', { paymentId: payment.id });
});

test('facts no gateway code may send are refused before anything is decided', async () => {
  const payment = await start();
  const bad = [
    { status: 'ACTIVE', captures: [] },
    { captures: [] },
    ...[
      { gatewayPaymentId: 'A ' },
      { gatewayPaymentId: '' },
      { currency: undefined },
      { currency: 'RUPEE' },
      { amountPaise: 0 },
      { amountPaise: String(GOLD_PAISE) },
      { refundedPaise: undefined },
      { refundedPaise: -1 },
      { refundPendingPaise: undefined },
    ].map((wrong) => paid(payment, capture(wrong))),
  ];
  for (const facts of bad) await expect(settle(payment, facts)).rejects.toThrow('settle needs');
  expect(await row(payment)).toMatchObject({ Status: 'PENDING', CaptureSeenAtUtc: null, FailedTries: 0 });
  expect(await seatOf(payment)).toBe(payment.held);
});

test('a hold of several seats: the refund gives back the seats that are left, and the quota once', async () => {
  jest.spyOn(logger, 'error').mockImplementation(() => {});
  const own = await t.openShow();
  await t.quota(own.id, t.gold, { limit: 9 });
  const group = async (labels) => {
    const held = await t.booking.hold(t.ctx, web, { showId: own.id, seatIds: t.ids(...labels) });
    const [{ Id }] = await t.rows('SELECT Id FROM dbo.SeatHold WHERE TenantId = :t AND PublicId = :id', {
      id: held.id,
    });
    return { ...(await pay(Id, { AmountPaise: labels.length * GOLD_PAISE })), showId: own.id };
  };
  const wrong = await group(['A1', 'A2']);
  await Promise.all([1, 2].map(() => settle(wrong, paid(wrong, capture({ gatewayPaymentId: 'short-1' })))));
  expect([await t.seatStates(own.id), await t.used(own.id, t.gold)]).toEqual([{}, 0]);
  await refunded(wrong, ['AMOUNT_MISMATCH', GOLD_PAISE, 'PENDING']);

  // One seat went to somebody else although the hold still looks alive.
  const lost = await group(['A3', 'A4']);
  await t.rows(
    "UPDATE dbo.ShowSeat SET Status = 'AVAILABLE', HoldId = NULL, HoldExpiresAtUtc = NULL WHERE TenantId = :t AND ShowId = :showId AND SeatId = :seatId",
    { showId: own.id, seatId: t.ids('A3')[0] },
  );
  const other = await t.booking.hold(t.ctx, web, { showId: own.id, seatIds: t.ids('A3') });
  await settle(lost, paid(lost, capture({ amountPaise: 2 * GOLD_PAISE })));
  await refunded(lost, ['SEATS_LOST', 2 * GOLD_PAISE, 'PENDING']);
  expect([await t.seatStates(own.id), await t.used(own.id, t.gold)]).toEqual([{ A3: other.id }, 1]);
});

test('released, cancelled or swept at the same moment as the money: one end, and all seats accounted for', async () => {
  const { RELEASE_EXPIRED_HOLDS } = require('../src');
  const { runBatches } = require('@cbp/common/jobs');
  const cancel = async (showId) => {
    const { rowVersion } = await t.call('get', `/shows/${showId}`);
    await t.call('post', `/shows/${showId}/cancel`, { rowVersion, cancelBookings: true }).catch(() => {});
  };
  for (const against of [
    (p) => t.booking.release(t.ctx, web, p.held),
    () => runBatches(RELEASE_EXPIRED_HOLDS, { batchSize: 500, maxBatches: 20 }),
    (p) => cancel(p.showId),
  ])
    for (let i = 0; i < 3; i += 1) {
      const own = await t.openShow();
      await t.quota(own.id, t.gold, { limit: 5 });
      const payment = await start({}, own);
      if (against.length === 0) await t.runOut(payment.held);
      const [result] = await Promise.all([settle(payment, paid(payment, capture())), against(payment)]);
      expect(result.status).toBe('CAPTURED');
      const booked = result.outcome === 'BOOKED';
      expect(await bookings(payment)).toBe(booked ? 1 : 0);
      expect(await refunds(payment)).toHaveLength(booked ? 0 : 1);
      const cancelled = (await t.call('get', `/shows/${own.id}`)).status === 'CANCELLED';
      expect(await seatOf(payment)).toBe(booked && !cancelled ? 'BOOKED' : 'AVAILABLE');
      expect(await t.used(own.id, t.gold)).toBe(booked && !cancelled ? 1 : 0);
    }
});

describe('paid twice', () => {
  test('two payments for one hold at the same time: one ticket, the other goes back', async () => {
    for (let i = 0; i < 4; i += 1) {
      const first = await start({ Status: 'EXPIRED' });
      const second = { ...first, ...(await pay(first.holdId)) };
      const results = await Promise.all([first, second].map((p) => settle(p, paid(p, capture()))));
      expect(results.map((r) => r.outcome).sort()).toEqual(['BOOKED', 'REFUND_DUE']);
      expect(await bookings(first)).toBe(1);
      expect(await refunds(first)).toEqual([['ALREADY_BOOKED', GOLD_PAISE, 'PENDING']]);
      expect(await seatOf(first)).toBe('BOOKED');
    }
  });

  test('twice on one order: one ticket and one refund, however often and from wherever it is asked', async () => {
    const payment = await start();
    const [a, b] = [capture({ capturedAtUtc: '2026-01-01T00:00:00.000Z' }), capture()];
    await Promise.all([
      settle(payment, paid(payment, b, a, b)),
      settle(payment, paid(payment, a, b)),
      settle(payment, paid(payment, b, a)),
    ]);
    await settle(payment, paid(payment, a, b));
    expect(await row(payment)).toMatchObject({ Outcome: 'BOOKED', GatewayPaymentId: a.gatewayPaymentId });
    expect(await bookings(payment)).toBe(1);
    expect(await refunds(payment)).toEqual([['DUPLICATE_CAPTURE', GOLD_PAISE, 'PENDING']]);
  });

  test('one short and one right: the right one is the payment, whichever came first', async () => {
    const payment = await start();
    const short = capture({ amountPaise: 100, capturedAtUtc: '2026-01-01T00:00:00.000Z' });
    expect(await settle(payment, paid(payment, short, capture()))).toMatchObject({ outcome: 'BOOKED' });
    expect(await refunds(payment)).toEqual([['DUPLICATE_CAPTURE', 100, 'PENDING']]);
  });

  test('another process noted the short one first: no ticket on the strength of the other', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    const payment = await start();
    const short = capture({ amountPaise: 100 });
    await change(
      payment,
      `GatewayPaymentId = '${short.gatewayPaymentId}', CapturedPaise = 100, CapturedCurrency = 'INR', CaptureSeenAtUtc = SYSUTCDATETIME()`,
    );
    await settle(payment, paid(payment, capture(), short));
    await refunded(
      payment,
      ['DUPLICATE_CAPTURE', GOLD_PAISE, 'PENDING'],
      ['AMOUNT_MISMATCH', 100, 'PENDING'],
    );
  });

  test('the second one comes long after the first was settled, as a ticket or as a refund', async () => {
    const booked = await start();
    const own = capture();
    await settle(booked, paid(booked, own));
    const back = capture({ refundedPaise: GOLD_PAISE });
    await settle(booked, paid(booked, own, capture(), back));
    expect((await refunds(booked)).sort()).toEqual([
      ['DUPLICATE_CAPTURE', GOLD_PAISE, 'PENDING'],
      ['DUPLICATE_CAPTURE', GOLD_PAISE, 'SETTLED_OUTSIDE'],
    ]);
    expect(await bookings(booked)).toBe(1);

    const due = await start();
    await settle(due, closed(due));
    const late = capture();
    await settle(due, paid(due, late));
    await settle(due, paid(due, late, capture()));
    await refunded(due, ['HOLD_ENDED', GOLD_PAISE, 'PENDING'], ['DUPLICATE_CAPTURE', GOLD_PAISE, 'PENDING']);
  });
});

describe('something goes wrong', () => {
  test('the confirm fails: the money is noted, a second capture still goes back, and later it is a ticket', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const payment = await start({ NextCheckAtUtc: null, Status: 'EXPIRED' });
    const [own, second] = [capture({ capturedAtUtc: '2026-01-01T00:00:00.000Z' }), capture()];
    const facts = paid(payment, own, second);
    breakAt(CONFIRM);
    mockBroken.error = new Error('b'.repeat(400));
    for (let i = 0; i < 5; i += 1) await expect(settle(payment, facts)).rejects.toThrow('bbb');
    const stored = await row(payment);
    expect(stored).toMatchObject({
      Status: 'EXPIRED',
      Outcome: null,
      GatewayPaymentId: own.gatewayPaymentId,
      FailedTries: 5,
      LastError: 'b'.repeat(300),
    });
    expect(stored.CaptureSeenAtUtc).not.toBeNull();
    expect(stored.NextCheckAtUtc).not.toBeNull();
    expect(await seatOf(payment)).toBe(payment.held);
    expect(await refunds(payment)).toEqual([['DUPLICATE_CAPTURE', GOLD_PAISE, 'PENDING']]);
    expect(warn).toHaveBeenCalledTimes(5);
    expect(error).toHaveBeenCalledTimes(1);

    // Closed by facts that are older than the money: the seat stays with it.
    expect(await settle(payment, closed(payment))).toMatchObject({ status: 'EXPIRED' });
    expect(await seatOf(payment)).toBe(payment.held);
    expect((await row(payment)).FailedTries).toBe(6);

    mockBroken.at = [];
    expect(await settle(payment, facts)).toMatchObject({ outcome: 'BOOKED' });
    expect(await refunds(payment)).toHaveLength(1);
    // It no longer needs anybody's attention.
    expect(await row(payment)).toMatchObject({ FailedTries: 0, LastError: null });
  });

  test('the second capture can’t be stored: the ticket is made, and even after 72 hours it is asked again', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const payment = await start({ OrderExpiresAtUtc: new Date(Date.now() - 1000) });
    await change(payment, 'CreatedAtUtc = DATEADD(HOUR, -73, SYSUTCDATETIME())');
    const facts = paid(payment, capture({ capturedAtUtc: '2026-01-01T00:00:00.000Z' }), capture());
    breakAt(DUPLICATES);
    await expect(settle(payment, facts)).rejects.toThrow('broken');
    const stored = await row(payment);
    expect(stored).toMatchObject({ Outcome: 'BOOKED', FailedTries: 1, LastError: 'broken' });
    expect(stored.NextCheckAtUtc).not.toBeNull();
    mockBroken.at = [];
    await settle(payment, facts);
    expect(await refunds(payment)).toEqual([['DUPLICATE_CAPTURE', GOLD_PAISE, 'PENDING']]);

    // Both at once count as one try.
    const both = await start();
    breakAt(DUPLICATES, CONFIRM);
    await expect(settle(both, paid(both, capture(), capture()))).rejects.toThrow('broken');
    expect(await row(both)).toMatchObject({ Outcome: null, FailedTries: 1 });
    expect(warn).toHaveBeenCalledTimes(3);
  });

  test('the money can’t be noted: that is counted too, and asked again within a minute', async () => {
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const payment = await start({ NextCheckAtUtc: new Date(Date.now() + 3600e3) });
    breakAt(NOTE);
    await expect(settle(payment, paid(payment, capture()))).rejects.toThrow('broken');
    const stored = await row(payment);
    expect(stored).toMatchObject({ FailedTries: 1, CaptureSeenAtUtc: null });
    expect(seconds(stored.NextCheckAtUtc, Date.now())).toBeLessThanOrEqual(61);
    // Not even counting works: the first error is the one that is told.
    const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
    breakAt(NOTE, 'FailedTries + 1');
    await expect(settle(payment, paid(payment, capture()))).rejects.toThrow('broken');
    expect(log).toHaveBeenCalledTimes(1);
  });

  test('settled by somebody else while ours fails: that is no failure', async () => {
    const payment = await start();
    const facts = paid(payment, capture());
    breakAt("Status = 'CONVERTED'");
    let go;
    const inside = new Promise((entered) => {
      mockBroken.wait = () => {
        entered();
        return new Promise((resolve) => (go = resolve));
      };
    });
    const ours = settle(payment, facts);
    await inside;
    Object.assign(mockBroken, { at: [], wait: null });
    const theirs = await settle(payment, facts);
    go();
    expect(await ours).toEqual(theirs);
    // Older facts, without the money, after it.
    expect(await settle(payment, { status: 'PENDING', captures: [] })).toEqual(theirs);
    expect(await row(payment)).toMatchObject({ Outcome: 'BOOKED', FailedTries: 0 });
  });

  test('refunded by hand while the confirm kept failing: no ticket', async () => {
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const payment = await start();
    const own = capture();
    breakAt(CONFIRM);
    await expect(settle(payment, paid(payment, own))).rejects.toThrow('broken');
    mockBroken.at = [];
    await settle(payment, paid(payment, { ...own, refundedPaise: GOLD_PAISE }));
    await refunded(payment, ['REFUNDED_OUTSIDE', GOLD_PAISE, 'SETTLED_OUTSIDE']);
  });

  test('the gateway no longer shows the noted money: nothing is given or sent, and it is counted', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const payment = await start();
    await change(
      payment,
      "GatewayPaymentId = CONCAT('gone-', Id), CapturedPaise = AmountPaise, CapturedCurrency = Currency, CaptureSeenAtUtc = SYSUTCDATETIME()",
    );
    expect(await settle(payment, closed(payment))).toMatchObject({ status: 'PENDING', outcome: null });
    expect((await row(payment)).FailedTries).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect([await bookings(payment), await refunds(payment)]).toEqual([0, []]);
  });
});

test('another company can’t settle it, a duplicate has no order of its own, and it needs its own transactions', async () => {
  const payment = await start();
  const facts = paid(payment, capture());
  await expect(settle(payment, facts, t.ctxB)).rejects.toThrow('first payment');
  await expect(settle(payment, closed(payment), t.ctxB)).rejects.toThrow('first payment');
  expect(await row(payment)).toMatchObject({ Status: 'PENDING', CaptureSeenAtUtc: null });
  expect(await seatOf(payment)).toBe(payment.held);
  await settle(payment, paid(payment, ...facts.captures, capture()));
  const [twice] = await t.rows('SELECT Id FROM dbo.Payment WHERE TenantId = :t AND DuplicateOfId = :id', {
    id: payment.id,
  });
  await expect(settle({ id: twice.Id }, facts)).rejects.toThrow('first payment');
  await expect(withTransaction(t.ctx, () => settle(payment, facts))).rejects.toThrow(
    'transactions of its own',
  );
});
