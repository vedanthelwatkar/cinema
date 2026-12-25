'use strict';
// Starting a payment, its state, and the jobs behind it, on real SQL Server against a gateway in memory.
const { randomUUID } = require('node:crypto');
const {
  closeDb,
  withTransaction,
  withSystemContext,
  getModels,
  getSequelize,
  QueryTypes,
} = require('@cbp/db');
const { createGatewaySecrets } = require('@cbp/common/gatewaySecrets');
const { logger } = require('@cbp/common/logger');
const { createBooking, paymentJobs } = require('../src');
const { createGateways } = require('../src/payments');
const { createFakeCashfree } = require('./fakeCashfree');
const { coreSetup, refusal, TAX, GOLD_PAISE } = require('./coreSetup');

const env = {
  CREDENTIALS_ENCRYPTION_KEY: 'ab'.repeat(32),
  OUTBOUND_TIMEOUT_MS: 5000,
  PAYMENT_ENVIRONMENT: 'SANDBOX',
  PAYMENT_WINDOW_SECONDS: 1680,
  PAYMENT_SETTLE_SECONDS: 600,
};
const customer = { name: 'Asha', mobile: '9876543210', email: 'asha@example.test' };
const returnUrlOf = (id) => `https://a.example.test/payment/${id}`;

let t;
let companyId;
let cashfree;
let booking;
let jobs;

/** An account of the company; its keys are those of the gateway in memory. */
const account = (extra = {}, as = t.ctx, gateway = cashfree) => {
  const own = { TenantId: as.tenantId, PublicId: randomUUID() };
  return withTransaction(as, () =>
    getModels().PaymentGatewayConfig.create({
      ...own,
      CompanyId: companyId,
      Provider: 'CASHFREE',
      Environment: 'SANDBOX',
      MerchantId: gateway.appId,
      ...createGatewaySecrets(env).first(own, gateway.secretKey),
      ...extra,
    }),
  );
};
const noAccounts = () =>
  t.rows('UPDATE dbo.PaymentGatewayConfig SET IsActive = 0 WHERE TenantId = :t AND IsActive = 1');

const held = async (guest, show, ...labels) =>
  (await booking.hold(t.ctx, guest, { showId: show.id, seatIds: t.ids(...labels) })).id;
const start = (guest, hold) => booking.startPayment(t.ctx, guest, hold, customer, returnUrlOf);
const status = async (guest, id) => {
  await change(id, 'LastCheckedAtUtc = NULL');
  return booking.getPayment(t.ctx, guest, id);
};
const change = (id, set) =>
  t.rows(`UPDATE dbo.Payment SET ${set} WHERE TenantId = :t AND PublicId = :id`, { id });
const row = async (id) =>
  (await t.rows('SELECT * FROM dbo.Payment WHERE TenantId = :t AND PublicId = :id', { id }))[0];
const holdRow = async (id) =>
  (await t.rows('SELECT * FROM dbo.SeatHold WHERE TenantId = :t AND PublicId = :id', { id }))[0];
const refundOf = async (id) =>
  (
    await t.rows(
      'SELECT r.* FROM dbo.Refund r JOIN dbo.Payment p ON p.TenantId = r.TenantId AND p.Id = r.PaymentId WHERE r.TenantId = :t AND p.PublicId = :id',
      { id },
    )
  )[0];
const orderOf = (id) => cashfree.order(id.toLowerCase());
const callsFor = (id, method = '') =>
  cashfree.calls.filter((c) => c.startsWith(method) && c.includes(id.toLowerCase())).length;
// A second ago: "now" is rounded to a millisecond and may still lie ahead when the job looks.
const due = (id) => change(id, 'NextCheckAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME())');
const refundDue = (id) =>
  t.rows(
    'UPDATE r SET NextAttemptAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME()) FROM dbo.Refund r JOIN dbo.Payment p ON p.TenantId = r.TenantId AND p.Id = r.PaymentId WHERE r.TenantId = :t AND p.PublicId = :id AND r.NextAttemptAtUtc IS NOT NULL',
    { id },
  );
const inSeconds = (date) => Math.round((date - Date.now()) / 1000);
const inFuture = (hold, minutes) =>
  t.rows(
    'UPDATE p SET OrderRequestedAtUtc = DATEADD(MINUTE, -1, SYSUTCDATETIME()), OrderExpiresAtUtc = DATEADD(MINUTE, :minutes, SYSUTCDATETIME()) FROM dbo.Payment p JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId WHERE h.TenantId = :t AND h.PublicId = :hold',
    { hold, minutes },
  );
const near = (seconds, expected) => expect(Math.abs(seconds - expected)).toBeLessThan(8);

/** A guest who pays for A1 of a new show. */
async function paying() {
  const show = await t.openShow();
  const guest = await t.guest();
  const hold = await held(guest, show, 'A1');
  const { paymentId } = await start(guest, hold);
  return { show, guest, hold, id: paymentId };
}

beforeAll(async () => {
  t = await coreSetup();
  [{ companyId }] = await t.rows(
    'SELECT CompanyId AS companyId FROM dbo.Cinema WHERE TenantId = :t AND Id = :id',
    {
      id: t.cinemaId,
    },
  );
});
beforeEach(async () => {
  jest.spyOn(logger, 'warn').mockReturnValue(logger);
  jest.spyOn(logger, 'error').mockReturnValue(logger);
  cashfree = createFakeCashfree({ appId: `app-${randomUUID()}`, secretKey: randomUUID() });
  const gateways = createGateways(env, { fetch: cashfree.fetch });
  booking = createBooking({ procedures: TAX, env, gateways });
  jobs = paymentJobs(env, gateways);
  await noAccounts();
  await account();
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => closeDb());

describe('starting to pay', () => {
  test('from the hold to the ticket', async () => {
    const { show, guest, hold, id } = await paying();
    const stored = await holdRow(hold);
    expect(stored).toMatchObject({ CustomerName: 'Asha', CustomerMobile: '9876543210' });
    near(inSeconds(stored.ExpiresAtUtc), 1680);
    const [seat] = await t.rows(
      'SELECT HoldExpiresAtUtc FROM dbo.ShowSeat WHERE TenantId = :t AND ShowId = :id AND HoldId = :hold',
      { id: show.id, hold: stored.Id },
    );
    expect(seat.HoldExpiresAtUtc).toEqual(stored.ExpiresAtUtc);
    const payment = await row(id);
    expect(payment).toMatchObject({ Status: 'PENDING', GatewayOrderId: id.toLowerCase(), Currency: 'INR' });
    expect(stored.ExpiresAtUtc - payment.OrderExpiresAtUtc).toBe(600e3);
    near(inSeconds(payment.NextCheckAtUtc), 180);
    expect(orderOf(id)).toMatchObject({ amount: GOLD_PAISE / 100, status: 'ACTIVE' });
    expect(orderOf(id).asked.order_meta.return_url).toBe(returnUrlOf(id.toLowerCase()));

    const first = await status(guest, id);
    expect(first).toMatchObject({ state: 'WAITING', amountPaise: GOLD_PAISE, bookingId: null });
    expect(first.checkout).toEqual({
      provider: 'CASHFREE',
      paymentSessionId: `session_${id.toLowerCase()}`,
      mode: 'sandbox',
    });
    // Asked again at once: the gateway isn't.
    const before = callsFor(id);
    expect(await booking.getPayment(t.ctx, guest, id)).toEqual({ ...first, checkout: null });
    expect(callsFor(id)).toBe(before);

    cashfree.pay(id.toLowerCase());
    const paid = await status(guest, id);
    expect(paid).toMatchObject({ state: 'BOOKED', checkout: null, refundReason: null });
    expect(await booking.getBooking(t.ctx, guest, paid.bookingId)).toMatchObject({ status: 'CONFIRMED' });
    // Settled: never asked again. Pay once more shows the ticket.
    const settled = callsFor(id);
    await status(guest, id);
    expect(callsFor(id)).toBe(settled);
    expect(await start(guest, hold)).toEqual({ paymentId: null, bookingId: paid.bookingId });
  });

  test('again and again: the same payment, one order, and no more time', async () => {
    const { guest, hold, id } = await paying();
    const { ExpiresAtUtc } = await holdRow(hold);
    for (let i = 0; i < 3; i += 1)
      expect(await start(guest, hold)).toEqual({ paymentId: id, bookingId: null });
    expect((await holdRow(hold)).ExpiresAtUtc).toEqual(ExpiresAtUtc);
    expect(cashfree.calls.filter((c) => c === 'POST /orders')).toHaveLength(1);
  });

  test('twice at once: one payment and one order', async () => {
    const guest = await t.guest();
    const hold = await held(guest, await t.openShow(), 'A1');
    const both = await Promise.all(
      [1, 2, 3].map(() =>
        refusal(
          start(guest, hold).then((r) => {
            throw Object.assign(new Error('started'), { code: 'STARTED', details: r });
          }),
        ),
      ),
    );
    const ids = both.filter((r) => r.code === 'STARTED').map((r) => r.details.paymentId);
    expect(new Set(ids).size).toBe(1);
    for (const r of both.filter((x) => x.code !== 'STARTED'))
      expect(r).toEqual({ code: 'SERVICE_BUSY', details: { reason: 'PAYMENT_IN_PROGRESS' } });
    expect(cashfree.calls.filter((c) => c === 'POST /orders')).toHaveLength(1);
  });

  test('an answer that got lost: 503, and then the order that was made is found', async () => {
    const guest = await t.guest();
    const hold = await held(guest, await t.openShow(), 'A1');
    cashfree.failNext((next) => {
      next();
      throw new TypeError('fetch failed');
    });
    expect(await refusal(start(guest, hold))).toMatchObject({
      code: 'SERVICE_BUSY',
      details: { reason: 'GATEWAY' },
    });
    expect(await refusal(start(guest, hold))).toMatchObject({ details: { reason: 'PAYMENT_IN_PROGRESS' } });
    await t.rows(
      'UPDATE p SET OrderRequestedAtUtc = DATEADD(MINUTE, -1, SYSUTCDATETIME()) FROM dbo.Payment p JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId WHERE h.TenantId = :t AND h.PublicId = :hold',
      { hold },
    );
    const { paymentId } = await start(guest, hold);
    expect((await row(paymentId)).Status).toBe('PENDING');
    expect(cashfree.calls.filter((c) => c === 'POST /orders')).toHaveLength(1);
  });

  test('an order that never arrived: made a minute later, or the seats are free again and count for nothing', async () => {
    const show = await t.openShow();
    const guest = await t.guest();
    const never = () => {
      throw new TypeError('fetch failed');
    };
    // With the usual times: an outage of a minute costs nobody their seats.
    const first = await held(await t.guest(), show, 'A5');
    const { GuestSessionId } = await holdRow(first);
    const other = { ...guest, guestSessionId: GuestSessionId };
    cashfree.failNext(never);
    await refusal(start(other, first));
    await t.rows(
      'UPDATE p SET OrderRequestedAtUtc = DATEADD(SECOND, -60, OrderRequestedAtUtc), OrderExpiresAtUtc = DATEADD(SECOND, -60, OrderExpiresAtUtc) FROM dbo.Payment p JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId WHERE h.TenantId = :t AND h.PublicId = :hold',
      { hold: first },
    );
    expect((await start(other, first)).paymentId).not.toBeNull();

    for (const label of ['A1', 'A2', 'A3']) {
      const hold = await held(guest, show, label);
      cashfree.failNext(never);
      await refusal(start(guest, hold));
      await inFuture(hold, 10);
      expect((await refusal(start(guest, hold))).code).toBe('HOLD_EXPIRED');
      expect(Object.keys(await t.seatStates(show.id))).toEqual(['A5']);
    }
  });

  test('refused by the gateway: 422, the seats are free, and other details may be tried at once', async () => {
    const show = await t.openShow();
    const guest = await t.guest();
    cashfree.failNext(() => new Response('{"code":"customer_details_invalid"}', { status: 400 }));
    expect(await refusal(start(guest, await held(guest, show, 'A1')))).toEqual({
      code: 'UNPROCESSABLE',
      details: { reason: 'PAYMENT_REFUSED' },
    });
    expect(await t.seatStates(show.id)).toEqual({});
    expect((await start(guest, await held(guest, show, 'A1'))).paymentId).not.toBeNull();
  });

  test('a mobile number corrected before paying is the one on the ticket', async () => {
    const { guest, hold, id } = await paying();
    await booking.startPayment(t.ctx, guest, hold, { name: 'Usha', mobile: '9876543211' }, returnUrlOf);
    cashfree.pay(id.toLowerCase());
    const { bookingId } = await status(guest, id);
    const [ticket] = await t.rows(
      'SELECT CustomerName, CustomerMobile, CustomerEmail FROM dbo.Booking WHERE TenantId = :t AND PublicId = :bookingId',
      { bookingId },
    );
    expect(ticket).toEqual({ CustomerName: 'Usha', CustomerMobile: '9876543211', CustomerEmail: null });
  });

  test('not for a hold that ran out, was released, or is somebody else’s', async () => {
    const show = await t.openShow();
    const guest = await t.guest();
    const gone = await held(guest, show, 'A1');
    await t.runOut(gone);
    expect((await refusal(start(guest, gone))).code).toBe('HOLD_EXPIRED');
    const hold = await held(guest, show, 'A2');
    expect((await refusal(start(await t.guest(), hold))).code).toBe('NOT_FOUND');
    const other = booking.startPayment(t.ctxB, guest, hold, customer, returnUrlOf);
    expect((await refusal(other)).code).toBe('NOT_FOUND');
    const { paymentId } = await start(guest, hold);
    expect((await refusal(booking.getPayment(t.ctx, await t.guest(), paymentId))).code).toBe('NOT_FOUND');
    expect((await refusal(booking.getPayment(t.ctxB, guest, paymentId))).code).toBe('NOT_FOUND');
    // Released while the checkout is open: nobody is sent to pay any more.
    await booking.release(t.ctx, guest, hold);
    expect((await refusal(start(guest, hold))).code).toBe('HOLD_EXPIRED');
    expect(await status(guest, paymentId)).toMatchObject({ state: 'WAITING', checkout: null });
  });

  test('other seats only after the paying ones were released; the third start is refused', async () => {
    const show = await t.openShow();
    const guest = await t.guest();
    for (const label of ['A1', 'A2']) {
      const hold = await held(guest, show, label);
      await start(guest, hold);
      expect(await refusal(held(guest, show, 'A3'))).toMatchObject({
        details: { reason: 'PAYMENT_IN_PROGRESS' },
      });
      expect(Object.keys(await t.seatStates(show.id))).toEqual([label]);
      await booking.release(t.ctx, guest, hold);
    }
    const third = await held(guest, show, 'A3');
    expect(await refusal(start(guest, third))).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'HELD_TOO_LONG' },
    });
    expect((await holdRow(third)).PaymentStartedAtUtc).toBeNull();
  });

  test('the order ends before the show does, and none is made when the show is nearly over', async () => {
    const show = await t.openShow();
    const ends = (minutes) =>
      t.rows(
        'UPDATE dbo.Show SET StartsAtUtc = DATEADD(MINUTE, -100, SYSUTCDATETIME()), EndsAtUtc = DATEADD(SECOND, :seconds, SYSUTCDATETIME()) WHERE TenantId = :t AND Id = :id',
        { id: show.id, seconds: minutes * 60 },
      );
    const [first, second] = [await t.guest(), await t.guest()];
    const holds = [await held(first, show, 'A1'), await held(second, show, 'A2')];
    await ends(25.9);
    const { paymentId } = await start(first, holds[0]);
    expect(inSeconds((await row(paymentId)).OrderExpiresAtUtc)).toBeLessThanOrEqual(26 * 60 - 600);
    await ends(20);
    expect((await refusal(start(second, holds[1]))).code).toBe('SHOW_NOT_OPEN');
  });
});

describe('the account that takes the money', () => {
  const tryNow = async () => {
    const guest = await t.guest();
    return refusal(start(guest, await held(guest, await t.openShow(), 'A1')));
  };

  test('a company that had its own never uses the one for all; one that never had does', async () => {
    await noAccounts();
    const all = await account({ CompanyId: null });
    await account({ Environment: 'PRODUCTION', MerchantId: 'real' });
    expect(await tryNow()).toEqual({ code: 'SERVICE_BUSY', details: { reason: 'NO_PAYMENT_ACCOUNT' } });
    expect(cashfree.calls).toEqual([]);
    // As if the company never had one.
    const [{ other }] = await t
      .rows(
        "INSERT INTO dbo.Company (TenantId, Name, ShortName, CompanyType, Pan) OUTPUT INSERTED.Id AS other VALUES (:t, 'Other', 'Other', 'PRIVATE_LIMITED', 'OTHER1234S')",
      )
      .catch(() => [{ other: null }]);
    const mine = companyId;
    expect(other).not.toBeNull();
    await t.rows('UPDATE dbo.Cinema SET CompanyId = :other WHERE TenantId = :t AND Id = :id', {
      other,
      id: t.cinemaId,
    });
    try {
      const guest = await t.guest();
      const { paymentId } = await start(guest, await held(guest, await t.openShow(), 'A1'));
      expect((await row(paymentId)).PaymentGatewayConfigId).toBe(all.Id);
    } finally {
      await t.rows('UPDATE dbo.Cinema SET CompanyId = :mine WHERE TenantId = :t AND Id = :id', {
        mine,
        id: t.cinemaId,
      });
    }
  });

  test('a payment stays with the account that took it, after another one came', async () => {
    const { guest, id } = await paying();
    await noAccounts();
    await account({ MerchantId: 'another' });
    cashfree.pay(id.toLowerCase());
    expect((await status(guest, id)).state).toBe('BOOKED');
  });
});

describe('the job that checks payments', () => {
  test('the customer closed the page: the ticket is made, and the order is looked at twice more', async () => {
    const { id } = await paying();
    cashfree.pay(id.toLowerCase());
    await due(id);
    await jobs.reconcilePayments();
    let p = await row(id);
    expect(p).toMatchObject({ Status: 'CAPTURED', Outcome: 'BOOKED' });
    expect(p.NextCheckAtUtc - p.OrderExpiresAtUtc).toBe(10e3);
    // After the order's end: once more after 72 hours, and then never.
    await change(
      id,
      'OrderExpiresAtUtc = DATEADD(SECOND, -20, SYSUTCDATETIME()), NextCheckAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME())',
    );
    await jobs.reconcilePayments();
    p = await row(id);
    expect(p.NextCheckAtUtc - p.CreatedAtUtc).toBe(72 * 36e5);
    await change(
      id,
      'CreatedAtUtc = DATEADD(HOUR, -73, SYSUTCDATETIME()), NextCheckAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME())',
    );
    await jobs.reconcilePayments();
    expect((await row(id)).NextCheckAtUtc).toBeNull();
  });

  test('nobody paid: asked at the end of the order, then the seats are free and the gaps grow', async () => {
    const { show, guest, id } = await paying();
    await due(id);
    await jobs.reconcilePayments();
    let p = await row(id);
    expect([p.Status, p.NextCheckAtUtc - p.OrderExpiresAtUtc]).toEqual(['PENDING', 10e3]);
    cashfree.setStatus(id.toLowerCase(), 'EXPIRED');
    await change(
      id,
      'OrderExpiresAtUtc = DATEADD(SECOND, -300, SYSUTCDATETIME()), NextCheckAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME())',
    );
    await jobs.reconcilePayments();
    p = await row(id);
    expect(p.Status).toBe('EXPIRED');
    near(inSeconds(p.NextCheckAtUtc), 300);
    expect(await t.seatStates(show.id)).toEqual({});
    expect(await status(guest, id)).toMatchObject({ state: 'ENDED', checkout: null });
    // For three days, not longer.
    await change(
      id,
      'CreatedAtUtc = DATEADD(HOUR, -73, SYSUTCDATETIME()), NextCheckAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME())',
    );
    await jobs.reconcilePayments();
    expect((await row(id)).NextCheckAtUtc).toBeNull();
  });

  test('still open after its end: every minute while the seats are held, and shortly before that ends', async () => {
    const { id } = await paying();
    // An attempt that may still succeed keeps the order open.
    cashfree.attempt(id.toLowerCase(), {});
    cashfree.setStatus(id.toLowerCase(), 'EXPIRED');
    for (const [secondsAgo, next] of [
      [290, 60],
      [520, 35],
      [580, 580],
    ]) {
      await change(
        id,
        `OrderExpiresAtUtc = DATEADD(SECOND, -${secondsAgo}, SYSUTCDATETIME()), NextCheckAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME())`,
      );
      await jobs.reconcilePayments();
      const p = await row(id);
      expect(p.Status).toBe('PENDING');
      near(inSeconds(p.NextCheckAtUtc), next);
    }
  });

  test('keys that never worked: given up after 7 days', async () => {
    const guest = await t.guest();
    const hold = await held(guest, await t.openShow(), 'A1');
    const away = () => new Response('{}', { status: 401 });
    cashfree.failNext(away);
    await refusal(start(guest, hold));
    const [{ PublicId: id }] = await t.rows(
      'SELECT p.PublicId FROM dbo.Payment p JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId WHERE h.TenantId = :t AND h.PublicId = :hold',
      { hold },
    );
    const old =
      'CreatedAtUtc = DATEADD(DAY, -8, SYSUTCDATETIME()), OrderExpiresAtUtc = DATEADD(DAY, -8, SYSUTCDATETIME()), NextCheckAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME())';
    for (const expected of [
      ['EXPIRED', false],
      ['EXPIRED', true],
    ]) {
      cashfree.failNext(away);
      await change(id, old);
      await jobs.reconcilePayments();
      const p = await row(id);
      expect([p.Status, p.NextCheckAtUtc === null]).toEqual(expected);
    }
  });

  test('an order the gateway never got is given up after 15 minutes, and the seats are free', async () => {
    const show = await t.openShow();
    const guest = await t.guest();
    const hold = await held(guest, show, 'A1');
    cashfree.failNext(() => {
      throw new TypeError('fetch failed');
    });
    await refusal(start(guest, hold));
    const [{ PublicId: id }] = await t.rows(
      'SELECT p.PublicId FROM dbo.Payment p JOIN dbo.SeatHold h ON h.TenantId = p.TenantId AND h.Id = p.HoldId WHERE h.TenantId = :t AND h.PublicId = :hold',
      { hold },
    );
    await due(id);
    await jobs.reconcilePayments();
    expect((await row(id)).Status).toBe('CREATED');
    await change(
      id,
      'CreatedAtUtc = DATEADD(MINUTE, -16, SYSUTCDATETIME()), NextCheckAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME())',
    );
    await jobs.reconcilePayments();
    expect((await row(id)).Status).toBe('EXPIRED');
    expect(await t.seatStates(show.id)).toEqual({});
  });

  test('a gateway that is away: counted, tried again, and good again after an answer', async () => {
    const { id } = await paying();
    cashfree.failNext(() => {
      throw new TypeError('fetch failed');
    });
    await due(id);
    await jobs.reconcilePayments();
    let p = await row(id);
    expect(p).toMatchObject({ Status: 'PENDING', FailedTries: 1 });
    expect(p.LastError).toMatch(/can’t be reached/);
    near(inSeconds(p.NextCheckAtUtc), 60);
    await due(id);
    await jobs.reconcilePayments();
    p = await row(id);
    expect([p.FailedTries, p.LastError]).toEqual([0, null]);
  });

  test('two services at once ask once; an account of the other environment is never touched', async () => {
    const [one, two] = [await paying(), await paying()];
    await noAccounts();
    const real = await account({ Environment: 'PRODUCTION' });
    await change(two.id, `PaymentGatewayConfigId = ${real.Id}`);
    await Promise.all([due(one.id), due(two.id)]);
    const before = callsFor(one.id, 'GET');
    await Promise.all([jobs.reconcilePayments(), jobs.reconcilePayments()]);
    expect(callsFor(one.id, 'GET') - before).toBe(1);
    expect(callsFor(two.id, 'GET')).toBe(0);
    expect(inSeconds((await row(two.id)).NextCheckAtUtc)).toBeLessThanOrEqual(0);
    const { guest, id } = two;
    expect(await status(guest, id)).toMatchObject({ state: 'WAITING', checkout: null });
    await change(two.id, 'NextCheckAtUtc = DATEADD(DAY, 1, SYSUTCDATETIME())');
  });

  test('for a suspended company too', async () => {
    const { id } = await paying();
    cashfree.pay(id.toLowerCase());
    await due(id);
    const suspend = (status_) =>
      withSystemContext('test:payment', () =>
        getSequelize().query('UPDATE dbo.Tenant SET Status = :s WHERE Id = :id', {
          replacements: { s: status_, id: t.ctx.tenantId },
          type: QueryTypes.UPDATE,
        }),
      );
    await suspend('SUSPENDED');
    try {
      await jobs.reconcilePayments();
      expect((await row(id)).Outcome).toBe('BOOKED');
    } finally {
      await suspend('ACTIVE');
    }
  });
});

test('two companies in one run: each with its own keys, each result in its own company', async () => {
  const theirs = createFakeCashfree({ appId: `app-${randomUUID()}`, secretKey: randomUUID() });
  const { id } = await paying();
  const other = await coreSetup();
  const [{ CompanyId }] = await other.rows(
    'SELECT CompanyId FROM dbo.Cinema WHERE TenantId = :t AND Id = :id',
    {
      id: other.cinemaId,
    },
  );
  await account({ CompanyId, MerchantId: theirs.appId }, other.ctx, theirs);
  const gateways = createGateways(env, {
    fetch: (url, opts) => (opts.headers['x-client-id'] === theirs.appId ? theirs : cashfree).fetch(url, opts),
  });
  const engine = createBooking({ procedures: TAX, env, gateways });
  const guest = await other.guest();
  const hold = await engine.hold(other.ctx, guest, {
    showId: (await other.openShow()).id,
    seatIds: other.ids('A1'),
  });
  const { paymentId } = await engine.startPayment(other.ctx, guest, hold.id, customer, returnUrlOf);
  // Ours becomes a ticket, theirs a refund: its hold was released.
  await engine.release(other.ctx, guest, hold.id);
  cashfree.pay(id.toLowerCase());
  theirs.pay(paymentId.toLowerCase());
  await due(id);
  await other.rows(
    'UPDATE dbo.Payment SET NextCheckAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME()) WHERE TenantId = :t',
  );
  const both = paymentJobs(env, gateways);
  await both.reconcilePayments();
  await other.rows(
    'UPDATE dbo.Refund SET NextAttemptAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME()) WHERE TenantId = :t',
  );
  await both.sendRefunds();
  expect((await row(id)).Outcome).toBe('BOOKED');
  const refunds = await other.rows(
    'SELECT p.PublicId, p.Outcome, r.Status FROM dbo.Payment p JOIN dbo.Refund r ON r.TenantId = p.TenantId AND r.PaymentId = p.Id WHERE p.TenantId = :t',
  );
  expect(refunds).toEqual([{ PublicId: paymentId, Outcome: 'REFUND_DUE', Status: 'SENT' }]);
  expect(theirs.order(paymentId.toLowerCase()).refunds).toHaveLength(1);
  expect(theirs.calls.join()).not.toContain(id.toLowerCase());
  expect(cashfree.calls.join()).not.toContain(paymentId.toLowerCase());
});

describe('the job that sends refunds', () => {
  /** Money for a hold that was released before it came. */
  async function owed() {
    const { guest, hold, id } = await paying();
    await booking.release(t.ctx, guest, hold);
    cashfree.pay(id.toLowerCase());
    const p = await status(guest, id);
    expect(p).toMatchObject({ state: 'REFUND_DUE', refundReason: 'HOLD_ENDED', bookingId: null });
    await refundDue(id);
    return id;
  }
  const back = (id) => orderOf(id).refunds;

  test('sent once, also by two services at once, and followed until the money is back', async () => {
    const id = await owed();
    await Promise.all([jobs.sendRefunds(), jobs.sendRefunds()]);
    expect(back(id).map((r) => r.amount)).toEqual([GOLD_PAISE / 100]);
    let r = await refundOf(id);
    expect(r).toMatchObject({ Status: 'SENT', GatewayRefundId: back(id)[0].cfId });
    near(inSeconds(r.NextAttemptAtUtc), 60);
    back(id)[0].status = 'SUCCESS';
    await refundDue(id);
    await jobs.sendRefunds();
    r = await refundOf(id);
    expect(r).toMatchObject({ Status: 'SUCCEEDED', NextAttemptAtUtc: null });
    expect(r.CompletedAtUtc).not.toBeNull();
    await jobs.sendRefunds();
    expect(back(id)).toHaveLength(1);
  });

  test('an answer that got lost: tried again under the same reference, and still one refund', async () => {
    const id = await owed();
    const calls = cashfree.calls.length;
    // Its two questions are answered; the refund itself is made and the answer is lost.
    cashfree.failNext((next) => next());
    cashfree.failNext((next) => next());
    cashfree.failNext((next) => {
      next();
      throw new TypeError('fetch failed');
    });
    await jobs.sendRefunds();
    expect(cashfree.calls.length - calls).toBe(3);
    let r = await refundOf(id);
    expect(r).toMatchObject({ Status: 'PENDING', FailedTries: 1 });
    near(inSeconds(r.NextAttemptAtUtc), 60);
    await refundDue(id);
    await jobs.sendRefunds();
    r = await refundOf(id);
    expect([r.Status, r.FailedTries, back(id).length]).toEqual(['SENT', 0, 1]);
  });

  test('sent back by hand meanwhile: nothing is sent; one the gateway refuses is left for staff', async () => {
    const byHand = await owed();
    cashfree.refundByHand(byHand.toLowerCase(), orderOf(byHand).payments[0], GOLD_PAISE / 100);
    await jobs.sendRefunds();
    expect([(await refundOf(byHand)).Status, back(byHand).length]).toEqual(['SETTLED_OUTSIDE', 1]);

    const refused = await owed();
    await jobs.sendRefunds();
    back(refused)[0].status = 'REJECTED';
    await refundDue(refused);
    await jobs.sendRefunds();
    expect(await refundOf(refused)).toMatchObject({
      Status: 'FAILED',
      NextAttemptAtUtc: null,
      CompletedAtUtc: null,
    });
  });
});
