'use strict';
// What the payment tables refuse, whatever the code does (docs/payments.md → Payment states, Rules for the payment tables).
const { randomUUID } = require('node:crypto');
const { closeDb, withTransaction, getModels } = require('@cbp/db');
const { coreSetup, GOLD_PAISE } = require('./coreSetup');

const SEALED = 'gcm2:0a1b2c3d:c2VhbGVk';
const soon = () => new Date(Date.now() + 60e3);
let t;
let web;
let config;
let modeId;

const create = (model, row, as = t.ctx) =>
  withTransaction(as, () => getModels()[model].create({ TenantId: as.tenantId, ...row }));
/** Why the database says no: its message names the constraint or index. */
const refused = async (promise) => {
  const err = await promise.then(
    () => null,
    (e) => e,
  );
  return err && `${err.message} ${err.parent?.message}`;
};
const account = (extra = {}) => ({
  Provider: 'CASHFREE',
  Environment: 'SANDBOX',
  MerchantId: randomUUID(),
  SecretEncrypted: SEALED,
  ...extra,
});

let seat = 0;
let show;
/** A new hold of one gold seat; with `booked`, already a booking. */
async function newHold(booked = false) {
  if (seat % 10 === 0) show = await t.openShow();
  seat += 1;
  const held = await t.booking.hold(t.ctx, web, {
    showId: show.id,
    seatIds: t.ids(`A${((seat - 1) % 10) + 1}`),
  });
  const [{ Id }] = await t.rows('SELECT Id FROM dbo.SeatHold WHERE TenantId = :t AND PublicId = :id', {
    id: held.id,
  });
  const bookingId = booked ? (await t.booking.confirm(t.ctx, Id)).bookingId : null;
  return { HoldId: Id, bookingId };
}
const started = (HoldId, extra = {}) => ({
  HoldId,
  Provider: 'CASHFREE',
  PaymentGatewayConfigId: config.Id,
  Currency: 'INR',
  AmountPaise: GOLD_PAISE,
  OrderExpiresAtUtc: soon(),
  NextCheckAtUtc: soon(),
  ...extra,
});
const pending = (HoldId, extra) =>
  started(HoldId, { Status: 'PENDING', GatewayOrderId: randomUUID(), ...extra });
/** The gateway has the money. */
const seen = () => ({
  GatewayOrderId: randomUUID(),
  GatewayPaymentId: randomUUID(),
  CapturedPaise: GOLD_PAISE,
  CapturedCurrency: 'INR',
  CaptureSeenAtUtc: new Date(),
});
const refundDue = (HoldId, extra) =>
  started(HoldId, {
    ...seen(),
    Status: 'CAPTURED',
    Outcome: 'REFUND_DUE',
    OutcomeReason: 'SEATS_LOST',
    ...extra,
  });
const ticket = ({ HoldId, bookingId }, extra) =>
  started(HoldId, { ...seen(), Status: 'CAPTURED', Outcome: 'BOOKED', BookingId: bookingId, ...extra });

beforeAll(async () => {
  t = await coreSetup();
  web = await t.partner('ONLINE');
  config = await create('PaymentGatewayConfig', account());
  [{ id: modeId }] = await t.rows('SELECT TOP 1 PaymentModeId AS id FROM Master.PaymentMode');
});
afterAll(() => closeDb());

describe('the gateway account', () => {
  test('one in use per company and environment, for "every company" too; an old one stays', async () => {
    const [{ CompanyId }] = await t.rows(
      'SELECT CompanyId FROM dbo.Cinema WHERE TenantId = :t AND Id = :id',
      {
        id: t.cinemaId,
      },
    );
    const index = 'UQ_PaymentGatewayConfig_TenantId_CompanyId_Environment_Active';
    expect(await refused(create('PaymentGatewayConfig', account()))).toContain(index);
    await create('PaymentGatewayConfig', account({ CompanyId }));
    expect(await refused(create('PaymentGatewayConfig', account({ CompanyId })))).toContain(index);
    await create('PaymentGatewayConfig', account({ CompanyId, IsActive: false }));
    await create('PaymentGatewayConfig', account({ CompanyId, Environment: 'PRODUCTION' }));
  });

  test('a secret in plain text is refused', async () => {
    const named = 'CK_PaymentGatewayConfig_Sealed';
    const off = { IsActive: false };
    expect(
      await refused(create('PaymentGatewayConfig', account({ ...off, SecretEncrypted: 'plain' }))),
    ).toContain(named);
    expect(
      await refused(create('PaymentGatewayConfig', account({ ...off, SecretOldEncrypted: 'plain' }))),
    ).toContain(named);
  });
});

describe('a payment', () => {
  test('one live payment per hold; after it ended another may start', async () => {
    const { HoldId } = await newHold();
    const first = await create('Payment', started(HoldId));
    expect(await refused(create('Payment', pending(HoldId)))).toContain('UQ_Payment_TenantId_HoldId_Live');
    await t.rows(
      "UPDATE dbo.Payment SET Status = 'FAILED', NextCheckAtUtc = NULL WHERE TenantId = :t AND Id = :id",
      { id: first.Id },
    );
    await create('Payment', pending(HoldId));
  });

  test('captured always has an outcome, and an outcome is always captured', async () => {
    const { HoldId } = await newHold();
    const settled = 'CK_Payment_Settled';
    const bad = [
      refundDue(HoldId, { Outcome: null }),
      refundDue(HoldId, { Outcome: null, OutcomeReason: null }),
      refundDue(HoldId, { OutcomeReason: null }),
      pending(HoldId, { Outcome: 'REFUND_DUE', OutcomeReason: 'SEATS_LOST' }),
      pending(HoldId, { OutcomeReason: 'SEATS_LOST' }),
      ticket({ HoldId, bookingId: null }),
    ];
    for (const row of bad) expect(await refused(create('Payment', row))).toContain(settled);
    await create('Payment', refundDue(HoldId));
  });

  test('a ticket only for exactly the right amount and currency, and once', async () => {
    const made = await newHold(true);
    for (const wrong of [
      { CapturedPaise: GOLD_PAISE - 1 },
      { CapturedPaise: GOLD_PAISE + 1 },
      { CapturedCurrency: 'USD' },
      { OutcomeReason: 'SEATS_LOST' },
    ])
      expect(await refused(create('Payment', ticket(made, wrong)))).toContain('CK_Payment_Settled');
    expect(await refused(create('Payment', refundDue(made.HoldId, { BookingId: made.bookingId })))).toContain(
      'CK_Payment_Settled',
    );
    await create('Payment', ticket(made));
    expect(await refused(create('Payment', ticket(made)))).toContain('UQ_Payment_TenantId_BookingId');
    const other = await newHold(true);
    expect(
      await refused(create('Payment', ticket({ HoldId: made.HoldId, bookingId: other.bookingId }))),
    ).toContain('FK_Payment_Booking');
    // The second payment for the same hold is money to give back.
    await create('Payment', refundDue(made.HoldId, { OutcomeReason: 'ALREADY_BOOKED' }));
  });

  test('noted money is noted whole, and is never forgotten', async () => {
    const { HoldId } = await newHold();
    for (const half of [
      { CapturedPaise: null },
      { CapturedCurrency: null },
      { CaptureSeenAtUtc: null },
      { CaptureSeenAtUtc: null, CapturedPaise: null, CapturedCurrency: null },
    ])
      expect(await refused(create('Payment', refundDue(HoldId, half)))).toContain('CK_Payment_Captured');
    expect(await refused(create('Payment', refundDue(HoldId, { GatewayPaymentId: null })))).toContain(
      'CK_Payment_Gateway',
    );
    const check = 'CK_Payment_NextCheck';
    expect(await refused(create('Payment', started(HoldId, { NextCheckAtUtc: null })))).toContain(check);
    const late = { ...seen(), Status: 'EXPIRED' };
    expect(await refused(create('Payment', started(HoldId, { ...late, NextCheckAtUtc: null })))).toContain(
      check,
    );
    await create('Payment', started(HoldId, late));
  });

  test('a gateway payment has its account and, once it can be paid, its order', async () => {
    const { HoldId } = await newHold();
    const named = 'CK_Payment_Gateway';
    for (const missing of [{ PaymentGatewayConfigId: null }, { OrderExpiresAtUtc: null }])
      expect(await refused(create('Payment', started(HoldId, missing)))).toContain(named);
    expect(await refused(create('Payment', pending(HoldId, { GatewayOrderId: null })))).toContain(named);
    expect(await refused(create('Payment', started(HoldId, { AmountPaise: 0 })))).toContain(
      'CK_Payment_Amounts',
    );
  });

  test('an order and a capture belong to one payment; ids differ by upper and lower case', async () => {
    const [a, b] = [await newHold(), await newHold()];
    const first = await create('Payment', refundDue(a.HoldId, { GatewayPaymentId: 'pay-x' }));
    const same = { GatewayOrderId: first.GatewayOrderId };
    expect(await refused(create('Payment', refundDue(b.HoldId, same)))).toContain(
      'UQ_Payment_TenantId_Provider_GatewayOrderId',
    );
    expect(await refused(create('Payment', refundDue(b.HoldId, { GatewayPaymentId: 'pay-x' })))).toContain(
      'UQ_Payment_TenantId_Provider_GatewayPaymentId',
    );
    await create('Payment', refundDue(b.HoldId, { GatewayPaymentId: 'PAY-X' }));
    // A second capture on the same order is a row of its own that points at the first one, and says so.
    const second = { ...same, OutcomeReason: 'DUPLICATE_CAPTURE', DuplicateOfId: first.Id };
    for (const half of [
      { OutcomeReason: 'SEATS_LOST' },
      { DuplicateOfId: null, GatewayOrderId: randomUUID() },
    ])
      expect(await refused(create('Payment', refundDue(a.HoldId, { ...second, ...half })))).toContain(
        'CK_Payment_Duplicate',
      );
    expect(await refused(create('Payment', refundDue(b.HoldId, second)))).toContain('FK_Payment_DuplicateOf');
    await create('Payment', refundDue(a.HoldId, second));
  });

  test('from started to a ticket, and a capture that comes after everything was closed', async () => {
    const step = (id, set) =>
      t.rows(`UPDATE dbo.Payment SET ${set} WHERE TenantId = :t AND Id = :id`, { id, order: randomUUID() });
    const noted =
      "GatewayPaymentId = CONCAT('late-', Id), CapturedPaise = AmountPaise, CapturedCurrency = Currency, CaptureSeenAtUtc = SYSUTCDATETIME()";
    const paid = await newHold(true);
    const { Id } = await create('Payment', started(paid.HoldId));
    await step(Id, "Status = 'PENDING', GatewayOrderId = :order");
    await step(Id, noted);
    await step(Id, `Status = 'CAPTURED', Outcome = 'BOOKED', BookingId = ${Number(paid.bookingId)}`);

    const { HoldId } = await newHold();
    const late = await create('Payment', pending(HoldId));
    await step(late.Id, "Status = 'EXPIRED', NextCheckAtUtc = NULL");
    // Noting it without a next check would leave the money to nobody.
    expect(await refused(step(late.Id, noted))).toContain('CK_Payment_NextCheck');
    await step(late.Id, `${noted}, NextCheckAtUtc = ISNULL(NextCheckAtUtc, SYSUTCDATETIME())`);
    await step(late.Id, "Status = 'CAPTURED', Outcome = 'REFUND_DUE', OutcomeReason = 'HOLD_ENDED'");
  });

  test('a partner’s and the box office’s own payment: booked at once, without a gateway', async () => {
    const own = ({ HoldId, bookingId }, extra) => ({
      HoldId,
      BookingId: bookingId,
      Provider: 'PARTNER',
      Status: 'CAPTURED',
      Outcome: 'BOOKED',
      Currency: 'INR',
      AmountPaise: GOLD_PAISE,
      CapturedPaise: GOLD_PAISE,
      CapturedCurrency: 'INR',
      CaptureSeenAtUtc: new Date(),
      Reference: 'BMS-1',
      ...extra,
    });
    const [partner, office] = [await newHold(true), await newHold(true)];
    const named = 'CK_Payment_Gateway';
    expect(await refused(create('Payment', own(partner, { Reference: null })))).toContain(named);
    expect(await refused(create('Payment', own(partner, { PaymentGatewayConfigId: config.Id })))).toMatch(
      /CK_Payment_Gateway|FK_Payment_PaymentGatewayConfig/,
    );
    expect(await refused(create('Payment', own(partner, { NextCheckAtUtc: soon() })))).toContain(named);
    await create('Payment', own(partner));
    expect(await refused(create('Payment', own(office, { Provider: 'OFFLINE' })))).toContain(named);
    await create('Payment', own(office, { Provider: 'OFFLINE', PaymentModeId: modeId }));
  });
});

describe('a refund', () => {
  test('one per payment; it has a next step while it is open and an end time when it is over', async () => {
    const { HoldId } = await newHold();
    const { Id: PaymentId } = await create('Payment', refundDue(HoldId));
    const row = (extra) => ({ PaymentId, AmountPaise: GOLD_PAISE, NextAttemptAtUtc: new Date(), ...extra });
    expect(await refused(create('Refund', row({ NextAttemptAtUtc: null })))).toContain(
      'CK_Refund_NextAttempt',
    );
    expect(await refused(create('Refund', row({ Status: 'FAILED' })))).toContain('CK_Refund_NextAttempt');
    expect(await refused(create('Refund', row({ Status: 'SUCCEEDED', NextAttemptAtUtc: null })))).toContain(
      'CK_Refund_Completed',
    );
    expect(await refused(create('Refund', row({ AmountPaise: 0 })))).toContain('CK_Refund_Amount');
    expect(await refused(create('Refund', row({ SettledOutsideRef: 'cash' })))).toContain(
      'CK_Refund_SettledOutside',
    );
    const { Id } = await create('Refund', row());
    expect(await refused(create('Refund', row()))).toContain('UQ_Refund_TenantId_PaymentId');
    const step = (set) => t.rows(`UPDATE dbo.Refund SET ${set} WHERE TenantId = :t AND Id = :id`, { id: Id });
    await step("Status = 'SENT'");
    await step("Status = 'FAILED', NextAttemptAtUtc = NULL");
    await step("Status = 'PENDING', NextAttemptAtUtc = SYSUTCDATETIME(), Attempt = Attempt + 1");
    await step("Status = 'FAILED', NextAttemptAtUtc = NULL");
    const byHand = "Status = 'SETTLED_OUTSIDE', CompletedAtUtc = SYSUTCDATETIME(), SettledOutsideBy = 1";
    expect(await refused(step(byHand))).toContain('CK_Refund_SettledOutside');
    await step(`${byHand}, SettledOutsideRef = N'UTR 1'`);
  });

  test('never for a payment that got its ticket or has no money', async () => {
    const made = await newHold(true);
    const { HoldId } = await newHold();
    for (const payment of [ticket(made), pending(HoldId)]) {
      const { Id: PaymentId } = await create('Payment', payment);
      expect(
        await refused(create('Refund', { PaymentId, AmountPaise: GOLD_PAISE, NextAttemptAtUtc: new Date() })),
      ).toContain('FK_Refund_Payment');
    }
  });
});

test('a webhook event is stored once, and has no next try once it is processed', async () => {
  const event = {
    PaymentGatewayConfigId: config.Id,
    Provider: 'CASHFREE',
    EventId: randomUUID(),
    EventType: 'PAYMENT_SUCCESS_WEBHOOK',
    ReceivedAtUtc: new Date(),
  };
  const { Id: id } = await create('PaymentWebhookEvent', event);
  // The job takes over 20 seconds later.
  const [{ wait }] = await t.rows(
    'SELECT DATEDIFF(SECOND, SYSUTCDATETIME(), NextTryAtUtc) AS wait FROM dbo.PaymentWebhookEvent WHERE TenantId = :t AND Id = :id',
    { id },
  );
  expect(wait).toBeGreaterThan(10);
  expect(await refused(create('PaymentWebhookEvent', event))).toContain(
    'UQ_PaymentWebhookEvent_TenantId_Provider_EventId',
  );
  expect(
    await refused(
      create('PaymentWebhookEvent', { ...event, EventId: randomUUID(), ProcessedAtUtc: new Date() }),
    ),
  ).toContain('CK_PaymentWebhookEvent_Processed');
});

test('another company sees nothing of them and can’t use this company’s account, hold or payment', async () => {
  const { HoldId } = await newHold();
  const { Id: PaymentId } = await create('Payment', refundDue(HoldId));
  await create('Refund', { PaymentId, AmountPaise: GOLD_PAISE, NextAttemptAtUtc: new Date() });
  const [seenByB] = await t.rows(
    `SELECT (SELECT COUNT(*) FROM dbo.PaymentGatewayConfig) + (SELECT COUNT(*) FROM dbo.Payment)
          + (SELECT COUNT(*) FROM dbo.PaymentWebhookEvent) + (SELECT COUNT(*) FROM dbo.Refund) AS n`,
    {},
    t.ctxB,
  );
  expect(seenByB).toEqual({ n: 0 });
  expect(await refused(create('Payment', started(HoldId), t.ctxB))).toMatch(/FK_Payment_/);
  expect(
    await refused(
      create('Refund', { PaymentId, AmountPaise: GOLD_PAISE, NextAttemptAtUtc: new Date() }, t.ctxB),
    ),
  ).toContain('FK_Refund_Payment');
});
