'use strict';
// Vouchers on real SQL Server (docs/booking-engine.md → Vouchers, D142): what they take off, that nobody uses one more
// often than allowed, and what happens to the use when the payment fails, the hold ends or money goes back.
const { randomUUID } = require('node:crypto');
const { closeDb, withTransaction, getModels } = require('@cbp/db');
const { createGatewaySecrets } = require('@cbp/common/gatewaySecrets');
const { logger } = require('@cbp/common/logger');
const { runBatches } = require('@cbp/common/jobs');
const { createBooking, RELEASE_EXPIRED_HOLDS } = require('../src');
const { createGateways } = require('../src/payments');
const { createFakeCashfree } = require('./fakeCashfree');
const { coreSetup, refusal, TAX, GOLD_PAISE, SILVER_PAISE } = require('./coreSetup');

const env = {
  CREDENTIALS_ENCRYPTION_KEY: 'ab'.repeat(32),
  OUTBOUND_TIMEOUT_MS: 5000,
  PAYMENT_ENVIRONMENT: 'SANDBOX',
  PAYMENT_WINDOW_SECONDS: 1680,
  PAYMENT_SETTLE_SECONDS: 600,
};
const urls = { returnUrlOf: (id) => `https://a.example.test/${id}`, notifyUrlOf: () => null };
const MOBILE = '9876543210';
const hours = (n) => new Date(Date.now() + n * 36e5).toISOString();

let t;
let cashfree;
let booking;
let codes = 0;

/** A voucher of ₹50 with one code, made through the back office. */
async function voucher(extra = {}) {
  codes += 1;
  const made = await t.call('post', '/vouchers', {
    name: `Voucher ${codes}`,
    codeType: 'SHARED',
    code: `TEST-${codes}`,
    discountType: 'FLAT',
    valuePaise: 5000,
    validFromUtc: hours(-1),
    validToUtc: hours(24),
    ...extra,
  });
  return { ...made, code: made.code ?? null };
}
const PERCENT_100 = { discountType: 'PERCENT', valuePaise: null, percentBps: 10000, usesPerCode: 100 };

const held = async (guest, show, ...labels) =>
  (await booking.hold(t.ctx, guest, { showId: show.id, seatIds: t.ids(...labels) })).id;
const apply = (guest, hold, code) => booking.applyVoucher(t.ctx, guest, hold, code);
const start = (guest, hold, mobile = MOBILE) =>
  booking.startPayment(t.ctx, guest, hold, { name: 'Asha', mobile }, urls);
const reasonOf = async (promise) => {
  const { code, details } = await refusal(promise);
  return details?.reason ? `${code} ${details.reason}` : code;
};
/** A new guest with one seat held, of `show` or a new one. */
async function buyer(label = 'A1', show = null) {
  const at = show ?? (await t.openShow());
  const guest = await t.guest();
  return { show: at, guest, hold: await held(guest, at, label) };
}
const holdRow = async (id) =>
  (await t.rows('SELECT * FROM dbo.SeatHold WHERE TenantId = :t AND PublicId = :id', { id }))[0];
const payments = (hold) =>
  t.rows(
    'SELECT p.*, r.AmountPaise AS RefundPaise FROM dbo.Payment p JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId LEFT JOIN dbo.Refund r ON r.TenantId = p.TenantId AND r.PaymentId = p.Id WHERE p.TenantId = :t AND h.PublicId = :hold ORDER BY p.Id',
    { hold },
  );
const state = async (guest, id) => {
  await t.rows('UPDATE dbo.Payment SET LastCheckedAtUtc = NULL WHERE TenantId = :t AND PublicId = :id', {
    id,
  });
  return booking.getPayment(t.ctx, guest, id);
};

beforeAll(async () => {
  t = await coreSetup();
});
beforeEach(async () => {
  jest.spyOn(logger, 'warn').mockReturnValue(logger);
  jest.spyOn(logger, 'error').mockReturnValue(logger);
  cashfree = createFakeCashfree({ appId: `app-${randomUUID()}`, secretKey: randomUUID() });
  booking = createBooking({ procedures: TAX, env, gateways: createGateways(env, { fetch: cashfree.fetch }) });
  await t.rows('UPDATE dbo.PaymentGatewayConfig SET IsActive = 0 WHERE TenantId = :t AND IsActive = 1');
  const own = { TenantId: t.ctx.tenantId, PublicId: randomUUID() };
  await withTransaction(t.ctx, () =>
    getModels().PaymentGatewayConfig.create({
      ...own,
      CompanyId: null,
      Provider: 'CASHFREE',
      Environment: 'SANDBOX',
      MerchantId: cashfree.appId,
      ...createGatewaySecrets(env).first(own, cashfree.secretKey),
    }),
  );
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => closeDb());

describe('on a hold', () => {
  test('the price and tax of the seats stay, the discount is beside them; another code replaces it; taken off again', async () => {
    const { guest, hold } = await buyer();
    const before = await booking.getHold(t.ctx, guest, hold);
    const [five, all] = [await voucher(), await voucher(PERCENT_100)];
    const after = await apply(guest, hold, five.code);
    expect(after).toEqual({
      ...before,
      discountPaise: 5000,
      toPayPaise: GOLD_PAISE - 5000,
      voucherCode: five.code,
    });
    expect(await apply(guest, hold, all.code)).toMatchObject({
      totalPaise: GOLD_PAISE,
      discountPaise: GOLD_PAISE,
      toPayPaise: 0,
    });
    expect(await booking.removeVoucher(t.ctx, guest, hold)).toEqual(before);
    expect(await booking.removeVoucher(t.ctx, guest, hold)).toEqual(before);
  });

  test('only the seats of its categories get cheaper', async () => {
    const show = await t.openShow();
    const guest = await t.guest();
    const hold = await held(guest, show, 'A1', 'B1');
    const silver = await voucher({ valuePaise: 100000, seatCategoryIds: [t.silver] });
    expect(await apply(guest, hold, silver.code)).toMatchObject({
      totalPaise: GOLD_PAISE + SILVER_PAISE,
      discountPaise: SILVER_PAISE,
      toPayPaise: GOLD_PAISE,
    });
    const gold = await buyer('A2', show);
    expect(await reasonOf(apply(gold.guest, gold.hold, silver.code))).toBe('VOUCHER_INVALID NOT_FOR_BOOKING');
  });

  test('what is refused, and that nothing is stored then', async () => {
    const { guest, hold } = await buyer();
    const off = await voucher();
    await t.call('post', `/vouchers/${off.id}/deactivate`, { rowVersion: off.rowVersion });
    const other = await t.call('post', '/cinemas', {
      ...(({ companyId, stateId, cityId, timeZoneId }) => ({ companyId, stateId, cityId, timeZoneId }))(
        await t.call('get', `/cinemas/${t.cinemaId}`),
      ),
      code: 'ELSE',
      name: 'Elsewhere',
      addressLine1: 'Main Road',
    });
    for (const [code, reason] of [
      ['NO-SUCH-CODE', 'NOT_FOUND'],
      [off.code, 'NOT_FOUND'],
      [(await voucher({ validFromUtc: hours(1) })).code, 'NOT_FOUND'],
      [(await voucher({ validFromUtc: hours(-3), validToUtc: hours(-1) })).code, 'EXPIRED'],
      [(await voucher({ cinemaIds: [other.id] })).code, 'NOT_FOR_BOOKING'],
      [(await voucher({ minOrderPaise: GOLD_PAISE + 1 })).code, 'MIN_ORDER'],
    ])
      expect(await reasonOf(apply(guest, hold, code))).toBe(`VOUCHER_INVALID ${reason}`);
    expect(await holdRow(hold)).toMatchObject({ VoucherId: null, VoucherCodeId: null });
    const fits = await voucher({ cinemaIds: [t.cinemaId], movieIds: [t.movieId], minOrderPaise: GOLD_PAISE });
    expect((await apply(guest, hold, fits.code)).discountPaise).toBe(5000);
  });

  test('not on somebody else’s hold, one that ended, or one being paid; not for a partner; not in another company', async () => {
    const { show, guest, hold } = await buyer();
    const { code } = await voucher();
    expect(await reasonOf(apply(await t.guest(), hold, code))).toBe('NOT_FOUND');
    expect(await reasonOf(booking.applyVoucher(t.ctxB, guest, hold, code))).toBe('NOT_FOUND');
    for (const side of ['ONLINE', 'POS']) {
      const partner = await t.partner(side);
      const theirs = await held(partner, show, side === 'POS' ? 'A3' : 'A4');
      expect(await reasonOf(apply(partner, theirs, code))).toBe('VOUCHER_INVALID NOT_FOR_BOOKING');
    }
    await start(guest, hold);
    expect(await reasonOf(apply(guest, hold, code))).toBe('CONFLICT PAYMENT_IN_PROGRESS');
    expect(await reasonOf(booking.removeVoucher(t.ctx, guest, hold))).toBe('CONFLICT PAYMENT_IN_PROGRESS');
    const late = await buyer('A2', show);
    await t.runOut(late.hold);
    expect(await reasonOf(apply(late.guest, late.hold, code))).toBe('HOLD_EXPIRED');
  });

  test('a code of one company is unknown in another', async () => {
    const { guest, hold } = await buyer();
    const secret = `B-${codes}`;
    await t.rows(
      `INSERT INTO dbo.Voucher (TenantId, Name, CodeType, DiscountType, ValuePaise, ValidFromUtc, ValidToUtc)
         VALUES (:t, N'Theirs', 'SHARED', 'FLAT', 5000, DATEADD(DAY, -1, SYSUTCDATETIME()), DATEADD(DAY, 1, SYSUTCDATETIME()));
         INSERT INTO dbo.VoucherCode (TenantId, VoucherId, Code) VALUES (:t, SCOPE_IDENTITY(), :secret);`,
      { secret },
      t.ctxB,
    );
    expect(await reasonOf(apply(guest, hold, secret))).toBe('VOUCHER_INVALID NOT_FOUND');
  });
});

describe('never more often than allowed', () => {
  test('ten people at the same moment, two uses left: two get it', async () => {
    const show = await t.openShow();
    const { code } = await voucher({ usesPerCode: 2 });
    const people = [];
    for (let i = 1; i <= 10; i += 1) people.push(await buyer(`A${i}`, show));
    const answers = await Promise.all(people.map((p) => reasonOf(apply(p.guest, p.hold, code))));
    expect(answers.filter((a) => a === 'NONE')).toHaveLength(2);
    // On a slow machine somebody waits too long for the others and is told to try again.
    for (const a of answers.filter((x) => x !== 'NONE'))
      expect(['VOUCHER_INVALID USED_UP', 'SERVICE_BUSY VOUCHER_IN_USE']).toContain(a);
  });

  test('a generated code: one booking each', async () => {
    const show = await t.openShow();
    const made = await voucher({ codeType: 'GENERATED', code: null, codeCount: 2, codePrefix: `G${codes}-` });
    const [one, two] = await t.rows(
      'SELECT Code FROM dbo.VoucherCode WHERE TenantId = :t AND VoucherId = :id ORDER BY Id',
      { id: made.id },
    );
    const [a, b] = [await buyer('A1', show), await buyer('A2', show)];
    await apply(a.guest, a.hold, one.Code);
    expect(await reasonOf(apply(b.guest, b.hold, one.Code))).toBe('VOUCHER_INVALID USED_UP');
    expect(await reasonOf(apply(b.guest, b.hold, two.Code))).toBe('NONE');
    // The same customer applies the same code again: it is still theirs.
    expect(await reasonOf(apply(a.guest, a.hold, one.Code))).toBe('NONE');
  });

  test('one mobile number, one use, also when two bookings are paid at the same moment', async () => {
    const show = await t.openShow();
    const { code } = await voucher({ perCustomerLimit: 1 });
    const [a, b, c] = [await buyer('A1', show), await buyer('A2', show), await buyer('A3', show)];
    for (const x of [a, b, c]) await apply(x.guest, x.hold, code);
    const answers = await Promise.all([a, b].map((x) => reasonOf(start(x.guest, x.hold))));
    expect(answers.sort()).toEqual(['NONE', 'VOUCHER_INVALID CUSTOMER_LIMIT']);
    // Another number passes, but changing it to the first one while paying doesn't.
    expect(await reasonOf(start(c.guest, c.hold, '9876543211'))).toBe('NONE');
    expect(await reasonOf(start(c.guest, c.hold))).toBe('VOUCHER_INVALID CUSTOMER_LIMIT');
    expect((await holdRow(c.hold)).CustomerMobile).toBe('9876543211');
    // The refused one keeps the seats and pays the full price.
    const refused = (await holdRow(a.hold)).PaymentStartedAtUtc ? b : a;
    await booking.removeVoucher(t.ctx, refused.guest, refused.hold);
    expect(await reasonOf(start(refused.guest, refused.hold))).toBe('NONE');
  });
});

describe('usable again', () => {
  const single = () => voucher({ usesPerCode: 1, perCustomerLimit: 1 });
  /** Whether a new customer with the same mobile number can use the code up to the payment. */
  const works = async (code) => {
    const next = await buyer();
    const answer = await reasonOf(apply(next.guest, next.hold, code));
    if (answer !== 'NONE') return answer;
    const paid = await reasonOf(start(next.guest, next.hold));
    await booking.release(t.ctx, next.guest, next.hold);
    return paid;
  };

  test('after the seats were given back, or the voucher was taken off', async () => {
    const { code } = await single();
    const { guest, hold } = await buyer();
    await apply(guest, hold, code);
    expect(await works(code)).toBe('VOUCHER_INVALID USED_UP');
    await booking.removeVoucher(t.ctx, guest, hold);
    expect(await works(code)).toBe('NONE');
    await apply(guest, hold, code);
    await booking.release(t.ctx, guest, hold);
    expect(await works(code)).toBe('NONE');
  });

  test('after a payment that failed for good', async () => {
    const { code } = await single();
    const { guest, hold } = await buyer();
    await apply(guest, hold, code);
    const { paymentId } = await start(guest, hold);
    expect(await works(code)).toBe('VOUCHER_INVALID USED_UP');
    const [{ Id }] = await payments(hold);
    await booking.settle(t.ctx, Id, { status: 'CLOSED', captures: [] });
    expect((await state(guest, paymentId)).state).toBe('ENDED');
    expect(await works(code)).toBe('NONE');
  });

  test('when the gateway refuses to make an order', async () => {
    const { code } = await single();
    const { guest, hold } = await buyer();
    await apply(guest, hold, code);
    cashfree.failNext(() => new Response('{"code":"customer_details_invalid"}', { status: 400 }));
    expect(await reasonOf(start(guest, hold))).toBe('UNPROCESSABLE PAYMENT_REFUSED');
    expect(await works(code)).toBe('NONE');
  });

  test('paid but no ticket: all the money back, and the voucher too', async () => {
    const { code } = await single();
    const { guest, hold } = await buyer();
    await apply(guest, hold, code);
    const { paymentId } = await start(guest, hold);
    await booking.release(t.ctx, guest, hold);
    cashfree.pay(paymentId.toLowerCase());
    expect(await state(guest, paymentId)).toMatchObject({ state: 'REFUND_DUE' });
    expect(await payments(hold)).toMatchObject([{ RefundPaise: String(GOLD_PAISE - 5000) }]);
    expect(await works(code)).toBe('NONE');
  });
});

describe('paying', () => {
  test('the gateway is asked for the rest, and the ticket shows both; the use counts for good', async () => {
    const { code } = await voucher({ usesPerCode: 1 });
    const { guest, hold } = await buyer();
    await apply(guest, hold, code);
    const { paymentId } = await start(guest, hold);
    expect(cashfree.order(paymentId.toLowerCase()).amount).toBe((GOLD_PAISE - 5000) / 100);
    cashfree.pay(paymentId.toLowerCase());
    const paid = await state(guest, paymentId);
    expect(paid).toMatchObject({ state: 'BOOKED', amountPaise: GOLD_PAISE - 5000 });
    expect(await booking.getBooking(t.ctx, guest, paid.bookingId)).toMatchObject({
      totalPaise: GOLD_PAISE,
      discountPaise: 5000,
      toPayPaise: GOLD_PAISE - 5000,
    });
    const next = await buyer();
    expect(await reasonOf(apply(next.guest, next.hold, code))).toBe('VOUCHER_INVALID USED_UP');
  });

  test('the full price instead of the rest: no ticket, all of it back', async () => {
    const { code } = await voucher();
    const { guest, hold } = await buyer();
    await apply(guest, hold, code);
    await start(guest, hold);
    const [{ Id }] = await payments(hold);
    const capture = {
      gatewayPaymentId: randomUUID(),
      amountPaise: GOLD_PAISE,
      refundedPaise: 0,
      refundPendingPaise: 0,
      currency: 'INR',
      method: 'upi',
      capturedAtUtc: new Date().toISOString(),
      offerIds: [],
    };
    await booking.settle(t.ctx, Id, { status: 'CLOSED', captures: [capture] });
    expect(await payments(hold)).toMatchObject([
      { OutcomeReason: 'AMOUNT_MISMATCH', BookingId: null, RefundPaise: String(GOLD_PAISE) },
    ]);
  });

  test('a voucher for the whole price: the ticket at once, no gateway, no payment, also without an account', async () => {
    await t.rows('UPDATE dbo.PaymentGatewayConfig SET IsActive = 0 WHERE TenantId = :t AND IsActive = 1');
    const { code } = await voucher({ ...PERCENT_100, usesPerCode: 1, perCustomerLimit: 1 });
    const { show, guest, hold } = await buyer();
    await apply(guest, hold, code);
    const twice = await Promise.all([start(guest, hold), start(guest, hold)]);
    expect(twice[0]).toEqual({ paymentId: null, bookingId: expect.any(String) });
    expect(twice[1]).toEqual(twice[0]);
    expect(cashfree.calls).toEqual([]);
    expect(await payments(hold)).toEqual([]);
    expect(await booking.getBooking(t.ctx, guest, twice[0].bookingId)).toMatchObject({
      status: 'CONFIRMED',
      totalPaise: GOLD_PAISE,
      discountPaise: GOLD_PAISE,
      toPayPaise: 0,
    });
    expect(await t.seatStates(show.id)).toEqual({ A1: 'BOOKED' });
    const next = await buyer();
    expect(await reasonOf(apply(next.guest, next.hold, code))).toBe('VOUCHER_INVALID USED_UP');
  });

  test('a free ticket for a hold that ran out: none, and the voucher works again once the job has ended it', async () => {
    const { code } = await voucher({ ...PERCENT_100, usesPerCode: 1 });
    const { guest, hold } = await buyer();
    await apply(guest, hold, code);
    await t.runOut(hold);
    expect(await reasonOf(start(guest, hold))).toBe('HOLD_EXPIRED');
    const next = await buyer();
    expect(await reasonOf(apply(next.guest, next.hold, code))).toBe('VOUCHER_INVALID USED_UP');
    await runBatches(RELEASE_EXPIRED_HOLDS, { batchSize: 500, maxBatches: 20 });
    expect(await reasonOf(apply(next.guest, next.hold, code))).toBe('NONE');
  });

  test('a free ticket while the seats are given back: a ticket or free seats, never both', async () => {
    const { code } = await voucher({ ...PERCENT_100, usesPerCode: 1 });
    const { show, guest, hold } = await buyer();
    await apply(guest, hold, code);
    const [started] = await Promise.all([reasonOf(start(guest, hold)), booking.release(t.ctx, guest, hold)]);
    const sold = started === 'NONE';
    expect(sold || started === 'HOLD_EXPIRED').toBe(true);
    expect(await t.seatStates(show.id)).toEqual(sold ? { A1: 'BOOKED' } : {});
    const next = await buyer();
    expect(await reasonOf(apply(next.guest, next.hold, code))).toBe(
      sold ? 'VOUCHER_INVALID USED_UP' : 'NONE',
    );
  });

  test('a show that is cancelled: the booking keeps the voucher used, and a hold gets no free ticket', async () => {
    const { code } = await voucher({ ...PERCENT_100, usesPerCode: 1 });
    const { show, guest, hold } = await buyer();
    await apply(guest, hold, code);
    const { bookingId } = await start(guest, hold);
    const other = await buyer('A2', show);
    await apply(other.guest, other.hold, (await voucher(PERCENT_100)).code);
    const { rowVersion } = await t.call('get', `/shows/${show.id}`);
    await t.call('post', `/shows/${show.id}/cancel`, { rowVersion, cancelBookings: true });
    expect((await booking.getBooking(t.ctx, guest, bookingId)).status).toBe('CANCELLED');
    expect(await reasonOf(start(other.guest, other.hold))).not.toBe('NONE');
    const next = await buyer();
    expect(await reasonOf(apply(next.guest, next.hold, code))).toBe('VOUCHER_INVALID USED_UP');
  });
});
