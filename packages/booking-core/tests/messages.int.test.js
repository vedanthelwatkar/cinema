'use strict';
// From a sale, a cancelled show or a refund to the queue of emails and out of it, on real SQL Server (D143).
const { randomUUID } = require('node:crypto');
const { closeDb, withTransaction, getModels } = require('@cbp/db');
const { createEmailJobs } = require('../src');
const { coreSetup, GOLD_PAISE } = require('./coreSetup');

const env = { NODE_ENV: 'test', CREDENTIALS_ENCRYPTION_KEY: 'ab'.repeat(32) };
const transport = { sendMail: jest.fn(async () => ({})), close: jest.fn() };
const mailer = { from: 'tickets@example.test', open: () => transport };
const unsent = createEmailJobs({ env });
const jobs = createEmailJobs({ env, mailer });

const gateway = () => ({
  Provider: 'CASHFREE',
  Environment: 'SANDBOX',
  MerchantId: randomUUID(),
  SecretEncrypted: 'gcm2:0a1b2c3d:c2VhbGVk',
});

let t;
let config;
let show;
let seat = 0;

beforeAll(async () => {
  t = await coreSetup();
  config = await withTransaction(t.ctx, () =>
    getModels().PaymentGatewayConfig.create({ ...gateway(), TenantId: t.ctx.tenantId }),
  );
  show = await t.openShow();
});
beforeEach(() => transport.sendMail.mockClear());
afterAll(() => closeDb());

/** A hold of one gold seat by a visitor of the website, with an address, and a payment for it. */
async function start({ buyer, onShow = show, email = `${randomUUID()}@example.test`, code } = {}) {
  seat += 1;
  const guest = buyer ?? (await t.guest());
  const held = await t.booking.hold(t.ctx, guest, {
    showId: onShow.id,
    seatIds: t.ids(`A${seat}`),
  });
  const discountPaise = code ? (await t.booking.applyVoucher(t.ctx, guest, held.id, code)).discountPaise : 0;
  await t.rows(
    "UPDATE dbo.SeatHold SET CustomerName = N'Asha', CustomerMobile = '+919800000001', CustomerEmail = :email WHERE TenantId = :t AND PublicId = :id",
    { email, id: held.id },
  );
  const [{ Id: holdId }] = await t.rows(
    'SELECT Id FROM dbo.SeatHold WHERE TenantId = :t AND PublicId = :id',
    {
      id: held.id,
    },
  );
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
      AmountPaise: GOLD_PAISE - discountPaise,
      DiscountPaise: discountPaise,
      OrderExpiresAtUtc: new Date(Date.now() + 900e3),
      NextCheckAtUtc: new Date(Date.now() + 180e3),
    }),
  );
  return { id: Id, orderId, holdId, email };
}
const pay = (payment, ...amounts) => payBack(payment, 0, ...amounts);
/** The last of the amounts has gone back at the gateway already, by so much. */
const payBack = (payment, refundedPaise, ...amounts) =>
  t.booking.settle(t.ctx, payment.id, {
    status: 'CLOSED',
    gatewayOrderId: payment.orderId,
    captures: amounts.map((amountPaise, i) => ({
      gatewayPaymentId: randomUUID(),
      amountPaise,
      refundedPaise: i === amounts.length - 1 ? refundedPaise : 0,
      refundPendingPaise: 0,
      currency: 'INR',
      method: 'upi',
      capturedAtUtc: new Date().toISOString(),
      offerIds: [],
    })),
  });
const buy = async (opts) => {
  const payment = await start(opts);
  await pay(payment, GOLD_PAISE);
  return payment;
};
const emails = async ({ email }) =>
  (
    await t.rows(
      'SELECT TemplateKey, Status, LastError, BookingId, RefundId, Attempts FROM dbo.EmailOutbox WHERE TenantId = :t AND [To] = :email ORDER BY Id',
      { email },
    )
  ).map((r) => [r.TemplateKey, r.Status, r.LastError]);
const marks = async () =>
  (
    await t.rows(
      `SELECT (SELECT COUNT(*) FROM dbo.Booking WHERE TenantId = :t AND EmailDueAtUtc IS NOT NULL)
            + (SELECT COUNT(*) FROM dbo.Refund WHERE TenantId = :t AND EmailDueAtUtc IS NOT NULL) AS n`,
    )
  )[0].n;
const setSwitch = (kind, value) =>
  t.rows(
    `DELETE FROM dbo.TenantSetting WHERE TenantId = :t AND [Key] = :key;
     INSERT INTO dbo.TenantSetting (TenantId, [Key], Value) SELECT :t, :key, :value WHERE :value <> '';`,
    { key: `EMAIL_${kind}`, value },
  );
const dueNow = () =>
  t.rows(
    "UPDATE dbo.EmailOutbox SET NextAttemptAtUtc = DATEADD(SECOND, -1, SYSUTCDATETIME()) WHERE TenantId = :t AND Status = 'PENDING'",
  );
const sentTo = ({ email }) =>
  transport.sendMail.mock.calls.map(([m]) => m).filter((m) => m.to.address === email);

test('a ticket: queued once, waits without a mail server, then goes out once', async () => {
  const mine = await buy();
  await unsent.queueEmails();
  await unsent.queueEmails();
  await unsent.sendEmails();
  expect(await emails(mine)).toEqual([['BOOKING_CONFIRMED', 'PENDING', null]]);
  expect(await marks()).toBe(0);

  // Two instances at once.
  await Promise.all([jobs.sendEmails(), jobs.sendEmails()]);
  await jobs.sendEmails();
  expect(await emails(mine)).toEqual([['BOOKING_CONFIRMED', 'SENT', null]]);
  const [mail, ...more] = sentTo(mine);
  expect(more).toEqual([]);
  expect(mail.from).toEqual({ name: 'Core Co', address: 'tickets@example.test' });
  expect(mail.text).toContain('Core Cinema');
  expect(mail.text).toContain('(Gold)');
  expect(mail.text).toContain('₹200.00');
  expect(mail.attachments.map((a) => a.cid)).toEqual(['ticket']);
});

test('no email: another seller’s customers, no address, or a kind that is switched off', async () => {
  const partner = await buy({ buyer: await t.partner('ONLINE') });
  const silent = await buy({ email: null });
  await setSwitch('BOOKING_CONFIRMED', '0');
  const off = await buy();
  await unsent.queueEmails();
  await setSwitch('BOOKING_CONFIRMED', '');
  // Switched on later: what was sold meanwhile stays without an email.
  await unsent.queueEmails();
  for (const p of [partner, silent, off]) expect(await emails(p)).toEqual([]);
  expect(await marks()).toBe(0);

  const later = await buy();
  await unsent.queueEmails();
  await setSwitch('BOOKING_CONFIRMED', '0');
  await jobs.sendEmails();
  await setSwitch('BOOKING_CONFIRMED', '');
  expect(await emails(later)).toEqual([['BOOKING_CONFIRMED', 'SKIPPED', 'Switched off by the company']]);
});

test('money without a ticket, and a second payment for the same seats: one email each', async () => {
  const wrong = await start();
  await pay(wrong, GOLD_PAISE - 100);
  const twice = await start();
  await pay(twice, GOLD_PAISE, GOLD_PAISE);
  await jobs.queueEmails();
  await jobs.sendEmails();
  expect(await emails(wrong)).toEqual([['PAYMENT_RETURNED', 'SENT', null]]);
  expect(sentTo(wrong)[0].text).toContain('No booking was made');
  expect(sentTo(wrong)[0].text).toContain('₹199.00');
  expect((await emails(twice)).map(([kind]) => kind).sort()).toEqual([
    'BOOKING_CONFIRMED',
    'PAYMENT_RETURNED',
  ]);
  const [second] = sentTo(twice).filter((m) => m.subject.includes('returning'));
  expect(second.text).toContain('more than one payment');
});

test('a second payment the gateway has given back itself: no email; a part of it: one about the rest', async () => {
  const all = await start();
  await payBack(all, GOLD_PAISE, GOLD_PAISE, GOLD_PAISE);
  const part = await start();
  await payBack(part, 5000, GOLD_PAISE, GOLD_PAISE);
  await jobs.queueEmails();
  await jobs.sendEmails();
  expect((await emails(all)).map(([kind]) => kind)).toEqual(['BOOKING_CONFIRMED']);
  expect((await emails(part)).map(([kind]) => kind).sort()).toEqual([
    'BOOKING_CONFIRMED',
    'PAYMENT_RETURNED',
  ]);
  const [rest] = sentTo(part).filter((m) => m.subject.includes('returning'));
  expect(rest.text).toContain('₹150.00');
});

test('one company switching a kind off changes nothing for another', async () => {
  const t1 = t;
  const [config1, show1, seat1] = [config, show, seat];
  await setSwitch('BOOKING_CONFIRMED', '0');
  const off = await buy();
  t = await coreSetup();
  config = await withTransaction(t.ctx, () =>
    getModels().PaymentGatewayConfig.create({ ...gateway(), TenantId: t.ctx.tenantId }),
  );
  show = await t.openShow();
  seat = 0;
  try {
    const on = await buy();
    await jobs.queueEmails();
    await jobs.sendEmails();
    expect(await emails(on)).toEqual([['BOOKING_CONFIRMED', 'SENT', null]]);
    expect(sentTo(on)).toHaveLength(1);
  } finally {
    [t, config, show, seat] = [t1, config1, show1, seat1 + 1];
    await setSwitch('BOOKING_CONFIRMED', '');
  }
  expect(await emails(off)).toEqual([]);
  expect(sentTo(off)).toEqual([]);
});

test('with a voucher: what was really paid; a free ticket gets its email too, and no money back when cancelled', async () => {
  const other = await t.openShow();
  seat = 0;
  const voucher = async (code, rule) =>
    (
      await t.call('post', '/vouchers', {
        name: code,
        codeType: 'SHARED',
        code,
        validFromUtc: new Date(Date.now() - 36e5).toISOString(),
        validToUtc: new Date(Date.now() + 864e5).toISOString(),
        ...rule,
      })
    ).code;
  const some = await start({
    onShow: other,
    code: await voucher('MAIL-50', { discountType: 'FLAT', valuePaise: 5000 }),
  });
  await pay(some, GOLD_PAISE - 5000);

  const guest = await t.guest();
  const held = await t.booking.hold(t.ctx, guest, { showId: other.id, seatIds: t.ids('A2') });
  const all = await voucher('MAIL-ALL', { discountType: 'PERCENT', percentBps: 10000, usesPerCode: 5 });
  await t.booking.applyVoucher(t.ctx, guest, held.id, all);
  const free = { email: `${randomUUID()}@example.test` };
  await t.booking.startPayment(
    t.ctx,
    guest,
    held.id,
    { name: 'Asha', mobile: '9800000002', email: free.email },
    { returnUrlOf: () => 'https://a.example.test', notifyUrlOf: () => null },
  );
  await jobs.queueEmails();
  await jobs.sendEmails();
  expect(sentTo(some)[0].text).toContain('Ticket price: ₹200.00\nVoucher: -₹50.00\nPaid: ₹150.00');
  expect(sentTo(free)[0].text).toContain('Paid: ₹0.00');

  transport.sendMail.mockClear();
  await t.call('post', `/shows/${other.id}/cancel`, { rowVersion: other.rowVersion, cancelBookings: true });
  await jobs.queueEmails();
  await jobs.sendEmails();
  expect(sentTo(some)[0].text).toContain('get your money back');
  expect(sentTo(free)[0].subject).toContain('was cancelled');
  expect(sentTo(free)[0].text).not.toContain('get your money back');
});

test('a cancelled show: told once, never confirmed afterwards; a show that is over gets nothing', async () => {
  const other = await t.openShow();
  seat = 0;
  const told = await buy({ onShow: other });
  await jobs.queueEmails();
  await jobs.sendEmails();
  const waiting = await buy({ onShow: other });
  await unsent.queueEmails();
  const fresh = await buy({ onShow: other });
  await t.call('post', `/shows/${other.id}/cancel`, { rowVersion: other.rowVersion, cancelBookings: true });
  await jobs.queueEmails();
  await jobs.sendEmails();
  expect(await emails(told)).toEqual([
    ['BOOKING_CONFIRMED', 'SENT', null],
    ['BOOKING_CANCELLED', 'SENT', null],
  ]);
  expect(await emails(waiting)).toEqual([
    ['BOOKING_CONFIRMED', 'SKIPPED', 'The booking was cancelled'],
    ['BOOKING_CANCELLED', 'SENT', null],
  ]);
  expect(await emails(fresh)).toEqual([['BOOKING_CANCELLED', 'SENT', null]]);

  const past = await t.openShow();
  seat = 0;
  const queued = await buy({ onShow: past });
  await unsent.queueEmails();
  const late = await buy({ onShow: past });
  await t.rows(
    `UPDATE dbo.EmailOutbox SET NotAfterUtc = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE TenantId = :t AND [To] = :email;
     UPDATE dbo.Show SET StartsAtUtc = DATEADD(HOUR, -4, SYSUTCDATETIME()), EndsAtUtc = DATEADD(MINUTE, -1, SYSUTCDATETIME()) WHERE TenantId = :t AND Id = :id;`,
    { email: queued.email, id: past.id },
  );
  // Without a mail server too: it must not go out when there is one some day.
  await unsent.queueEmails();
  await unsent.sendEmails();
  await jobs.sendEmails();
  expect(await emails(queued)).toEqual([['BOOKING_CONFIRMED', 'SKIPPED', 'The show is over']]);
  expect(await emails(late)).toEqual([]);
  expect(sentTo(queued)).toEqual([]);
});

test('a failed email waits, is tried again and then sent; an address that takes none is given up', async () => {
  const third = await t.openShow();
  seat = 0;
  const [slow, gone] = [await buy({ onShow: third }), await buy({ onShow: third })];
  await jobs.queueEmails();
  transport.sendMail.mockImplementation(async (m) => {
    throw m.to.address === gone.email
      ? Object.assign(new Error('no such user'), {
          code: 'EENVELOPE',
          command: 'RCPT TO',
          responseCode: 550,
          response: '550 5.1.1 no such user',
        })
      : Object.assign(new Error('later'), { code: 'EMESSAGE', responseCode: 451 });
  });
  await jobs.sendEmails();
  await jobs.sendEmails();
  expect(await emails(gone)).toEqual([['BOOKING_CONFIRMED', 'FAILED', 'EENVELOPE RCPT TO 550 5.1.1']]);
  expect(await emails(slow)).toEqual([['BOOKING_CONFIRMED', 'PENDING', 'EMESSAGE 451']]);
  expect(sentTo(slow)).toHaveLength(1);
  transport.sendMail.mockImplementation(async () => ({}));
  await dueNow();
  await jobs.sendEmails();
  expect(await emails(slow)).toEqual([['BOOKING_CONFIRMED', 'SENT', null]]);
  // The same email to the mail server, not a second one.
  expect(new Set(sentTo(slow).map((m) => m.messageId)).size).toBe(1);
});
