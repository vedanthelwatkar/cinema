'use strict';
// A5.7/A59 against real SQL Server: each purge removes only what is past retention, keeps
// PENDING email and live tokens, and respects the RefreshToken self-FK (ReplacedById).
const { randomBytes, randomUUID } = require('node:crypto');
const {
  initDb,
  closeDb,
  withSystemContext,
  withTransaction,
  getModels,
  getSequelize,
  QueryTypes,
} = require('@cbp/db');
const { testEnv } = require('../../../scripts/integration/migrator');
const { createTenant } = require('../../../scripts/integration/fixtures');
const { coreSetup, GOLD_PAISE } = require('../../../packages/booking-core/tests/coreSetup');
const { purge, PURGES } = require('../src/jobs/purge');

const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
const sql = (text, replacements) =>
  withSystemContext('test:purge', () =>
    getSequelize().query(text, { replacements, type: QueryTypes.SELECT }),
  );
const hash = () => randomBytes(32).toString('hex');
const byName = (name) => PURGES.find((p) => p.name === name);
let A;
let userId;

beforeAll(async () => {
  initDb(testEnv(), { logger });
  A = await createTenant('purge');
  [{ userId }] = await sql('SELECT TOP 1 Id AS userId FROM dbo.[User] WHERE TenantId = :t', { t: A.id });
});
afterAll(() => closeDb());

test('IdempotencyKey: expired rows go, live ones stay', async () => {
  const [{ oldId }] = await sql(
    `INSERT INTO dbo.IdempotencyKey (TenantId, PrincipalKey, Scope, [Key], RequestHash, Status, ExpiresAtUtc, CreatedAtUtc)
     OUTPUT INSERTED.Id AS oldId VALUES (:t, 'staff:1', 'POST /x', :k, :h, 'IN_PROGRESS', DATEADD(HOUR, -1, SYSUTCDATETIME()), DATEADD(HOUR, -25, SYSUTCDATETIME()))`,
    { t: A.id, k: randomUUID(), h: hash() },
  );
  const [{ liveId }] = await sql(
    `INSERT INTO dbo.IdempotencyKey (TenantId, PrincipalKey, Scope, [Key], RequestHash, Status, ExpiresAtUtc)
     OUTPUT INSERTED.Id AS liveId VALUES (:t, 'staff:1', 'POST /x', :k, :h, 'IN_PROGRESS', DATEADD(HOUR, 24, SYSUTCDATETIME()))`,
    { t: A.id, k: randomUUID(), h: hash() },
  );
  const out = await purge(byName('purgeIdempotencyKeys'), { batchSize: 1 });
  expect(out.skipped).toBe(false);
  expect(out.deleted).toBeGreaterThanOrEqual(1);
  const left = await sql('SELECT Id FROM dbo.IdempotencyKey WHERE Id IN (:ids)', { ids: [oldId, liveId] });
  expect(left.map((r) => Number(r.Id))).toEqual([Number(liveId)]);
});

test('RefreshToken: past retention goes in any batch size, a login’s whole chain too; live stays', async () => {
  const insert = (expiresDays, replacedById = null) =>
    sql(
      `INSERT INTO dbo.RefreshToken (TenantId, UserId, TokenHash, FamilyId, ExpiresAtUtc, CreatedAtUtc, ReplacedById, RevokedAtUtc, RevokedReason)
       OUTPUT INSERTED.Id AS id
       VALUES (:t, :u, :h, :f, DATEADD(DAY, :e, SYSUTCDATETIME()), DATEADD(DAY, :e - 30, SYSUTCDATETIME()), :r,
               CASE WHEN :r IS NULL THEN NULL ELSE SYSUTCDATETIME() END, CASE WHEN :r IS NULL THEN NULL ELSE 'ROTATED' END)`,
      { t: A.id, u: userId, h: hash(), f: randomUUID(), e: expiresDays, r: replacedById },
    ).then(([row]) => Number(row.id));
  const newer = await insert(-10); // old enough, but the row below still points at it
  const older = await insert(-10, newer);
  const live = await insert(5);
  // One row per batch: whatever order the server picks, the FK never fails.
  const out = await purge(byName('purgeRefreshTokens'), { batchSize: 1 });
  expect(out.skipped).toBe(false);
  const left = await sql('SELECT Id FROM dbo.RefreshToken WHERE Id IN (:ids)', { ids: [newer, older, live] });
  expect(left.map((r) => Number(r.Id))).toEqual([live]);

  // D87: a chain of rotations (each row points at the next) goes in one run at the real batch size.
  const chain = [await insert(-10)];
  for (let i = 0; i < 4; i += 1) chain.push(await insert(-10, chain.at(-1)));
  const kept = await insert(-10, live); // its successor is live
  const run = await purge(byName('purgeRefreshTokens'));
  expect(run.deleted).toBeGreaterThanOrEqual(6);
  const rest = await sql('SELECT Id FROM dbo.RefreshToken WHERE Id IN (:ids)', {
    ids: [...chain, kept, live],
  });
  expect(rest.map((r) => Number(r.Id))).toEqual([live]);
});

test('PasswordResetToken: 7 days past expiry goes; recent stays', async () => {
  const insert = (expiresDays) =>
    sql(
      `INSERT INTO dbo.PasswordResetToken (TenantId, UserId, TokenHash, ExpiresAtUtc, CreatedAtUtc)
       OUTPUT INSERTED.Id AS id VALUES (:t, :u, :h, DATEADD(DAY, :e, SYSUTCDATETIME()), DATEADD(DAY, :e - 1, SYSUTCDATETIME()))`,
      { t: A.id, u: userId, h: hash(), e: expiresDays },
    ).then(([row]) => Number(row.id));
  const old = await insert(-8);
  const recent = await insert(-2);
  await purge(byName('purgePasswordResetTokens'));
  const left = await sql('SELECT Id FROM dbo.PasswordResetToken WHERE Id IN (:ids)', { ids: [old, recent] });
  expect(left.map((r) => Number(r.Id))).toEqual([recent]);
});

test('EmailOutbox: old SENT, FAILED and SKIPPED go; PENDING never, however old; recent SENT stays', async () => {
  const insert = (status, days) =>
    sql(
      `INSERT INTO dbo.EmailOutbox (TenantId, [To], TemplateKey, PayloadJson, Status, UpdatedAtUtc, CreatedAtUtc)
       OUTPUT INSERTED.Id AS id VALUES (:t, 'x@example.test', 'TEST', '{}', :s, DATEADD(DAY, :d, SYSUTCDATETIME()), DATEADD(DAY, :d, SYSUTCDATETIME()))`,
      { t: A.id, s: status, d: days },
    ).then(([row]) => Number(row.id));
  const sent = await insert('SENT', -15);
  const failed = await insert('FAILED', -15);
  const skipped = await insert('SKIPPED', -15);
  const pending = await insert('PENDING', -60);
  const recent = await insert('SENT', -1);
  await purge(byName('purgeEmailOutbox'));
  const left = await sql('SELECT Id FROM dbo.EmailOutbox WHERE Id IN (:ids) ORDER BY Id', {
    ids: [sent, failed, skipped, pending, recent],
  });
  expect(left.map((r) => Number(r.Id))).toEqual([pending, recent]);
});

test('an instance that cannot take the job lock skips the run (LockTimeout 0, no queueing)', async () => {
  const { als } = require('../../../packages/db/src/cls');
  await withSystemContext('test:hold-lock', async (t) => {
    await getSequelize().query(
      "EXEC sp_getapplock @Resource = 'job:purge:EmailOutbox', @LockMode = 'Exclusive', @LockOwner = 'Transaction';",
      { transaction: t, type: QueryTypes.RAW },
    );
    // Another "instance": its own transaction on another connection, outside this one's CLS.
    const out = await als.exit(() => purge(byName('purgeEmailOutbox')));
    expect(out).toEqual({ deleted: 0, batches: 0, skipped: true });
  });
});

test('PaymentWebhookEvent: gone 90 days after it came, not a day before', async () => {
  const [{ accountId }] = await sql(
    `INSERT INTO dbo.PaymentGatewayConfig (TenantId, Provider, Environment, MerchantId, SecretEncrypted)
     OUTPUT INSERTED.Id AS accountId VALUES (:t, 'CASHFREE', 'SANDBOX', 'app', 'gcm2:x')`,
    { t: A.id },
  );
  const insert = (days) =>
    sql(
      `INSERT INTO dbo.PaymentWebhookEvent (TenantId, PaymentGatewayConfigId, Provider, EventId, EventType, ReceivedAtUtc, NextTryAtUtc)
       OUTPUT INSERTED.Id AS id VALUES (:t, :a, 'CASHFREE', :e, 'X', DATEADD(DAY, :ago, SYSUTCDATETIME()), NULL)`,
      { t: A.id, a: accountId, e: hash(), ago: -days },
    ).then(([row]) => Number(row.id));
  const old = await insert(91);
  const kept = await insert(89);
  expect((await purge(byName('purgeWebhookEvents'), { batchSize: 1 })).skipped).toBe(false);
  const left = await sql('SELECT Id FROM dbo.PaymentWebhookEvent WHERE Id IN (:ids)', { ids: [old, kept] });
  expect(left.map((r) => Number(r.Id))).toEqual([kept]);
});

describe('SeatHold: contact details of holds without a booking', () => {
  let t;
  let show;
  let accountId;
  let seat = 0;
  const insert = (text, r = {}) => t.rows(text, r).then(([row]) => row && Number(row.id));

  /** A hold with contact details; unless it is booked or still active, it ended this many days ago. */
  async function hold({ status = 'EXPIRED', daysAgo = 31, booked = false } = {}) {
    const guest = await t.guest();
    const label = `${seat < 10 ? 'A' : 'B'}${(seat % 10) + 1}`;
    seat += 1;
    const { id } = await t.booking.hold(t.ctx, guest, { showId: show.id, seatIds: t.ids(label) });
    const holdId = await insert(
      `UPDATE dbo.SeatHold SET CustomerName = N'Asha', CustomerMobile = '9000000000', CustomerEmail = N'a@example.test'
       OUTPUT INSERTED.Id AS id WHERE TenantId = :t AND PublicId = :id`,
      { id },
    );
    if (booked) await t.booking.confirm(t.ctx, holdId);
    else if (status !== 'ACTIVE') await t.booking.release(t.ctx, guest, id);
    if (booked || status !== 'ACTIVE')
      await t.rows(
        `UPDATE dbo.SeatHold SET EndedAtUtc = DATEADD(DAY, :ago, SYSUTCDATETIME()), Status = CASE WHEN Status = 'RELEASED' THEN :status ELSE Status END
          WHERE TenantId = :t AND Id = :holdId`,
        { ago: -daysAgo, status, holdId },
      );
    return holdId;
  }
  const MONEY = {
    GatewayPaymentId: null,
    CapturedPaise: null,
    CapturedCurrency: null,
    CaptureSeenAtUtc: null,
    Outcome: null,
    OutcomeReason: null,
    NextCheckAtUtc: null,
  };
  const soon = () => new Date(Date.now() + 60e3);
  const seen = () => ({
    GatewayPaymentId: randomUUID(),
    CapturedPaise: GOLD_PAISE,
    CapturedCurrency: 'INR',
    CaptureSeenAtUtc: new Date(),
  });
  const pay = (holdId, extra) =>
    withTransaction(t.ctx, () =>
      getModels().Payment.create({
        TenantId: t.A.id,
        HoldId: holdId,
        Provider: 'CASHFREE',
        PaymentGatewayConfigId: accountId,
        GatewayOrderId: randomUUID(),
        Currency: 'INR',
        AmountPaise: GOLD_PAISE,
        OrderExpiresAtUtc: soon(),
        ...MONEY,
        ...extra,
      }),
    ).then((p) => Number(p.Id));
  /** A hold whose money goes back; `refund` = the state of its refund, or null when none was made yet. */
  async function refundedHold(refund) {
    const holdId = await hold();
    const paymentId = await pay(holdId, {
      ...seen(),
      Status: 'CAPTURED',
      Outcome: 'REFUND_DUE',
      OutcomeReason: 'SEATS_LOST',
    });
    if (refund)
      await withTransaction(t.ctx, () =>
        getModels().Refund.create({
          TenantId: t.A.id,
          PaymentId: paymentId,
          PaymentOutcome: 'REFUND_DUE',
          AmountPaise: GOLD_PAISE,
          Status: refund,
          Attempt: 1,
          NextAttemptAtUtc: ['PENDING', 'SENT'].includes(refund) ? soon() : null,
          CompletedAtUtc: ['SUCCEEDED', 'SETTLED_OUTSIDE'].includes(refund) ? new Date() : null,
        }),
      );
    return holdId;
  }

  beforeAll(async () => {
    t = await coreSetup();
    show = await t.openShow();
    accountId = await insert(
      `INSERT INTO dbo.PaymentGatewayConfig (TenantId, Provider, Environment, MerchantId, SecretEncrypted)
       OUTPUT INSERTED.Id AS id VALUES (:t, 'CASHFREE', 'SANDBOX', 'app', 'gcm2:x')`,
    );
  });

  test('blanked after 30 days, unless it was booked or money is still open', async () => {
    const job = byName('blankHoldContacts');
    // A database used before may have old holds that are due by now: the count below is of this test's own.
    await purge(job);
    const blanked = {
      expired: await hold(),
      released: await hold({ status: 'RELEASED' }),
      failedPayment: await hold(),
      refunded: await refundedHold('SUCCEEDED'),
      settledOutside: await refundedHold('SETTLED_OUTSIDE'),
    };
    await pay(blanked.failedPayment, { Status: 'FAILED' });
    const kept = {
      recent: await hold({ daysAgo: 29 }),
      active: await hold({ status: 'ACTIVE' }),
      booked: await hold({ booked: true }),
      openPayment: await hold(),
      unsettled: await hold(),
      noRefundYet: await refundedHold(null),
      failedRefund: await refundedHold('FAILED'),
      refundOnItsWay: await refundedHold('SENT'),
    };
    await pay(kept.openPayment, { Status: 'PENDING', NextCheckAtUtc: soon() });
    await pay(kept.unsettled, { ...seen(), Status: 'EXPIRED', NextCheckAtUtc: soon() });

    // One at a time: the rows that must stay never stop the job from reaching the others.
    expect(await purge(job, { batchSize: 1 })).toMatchObject({ blanked: 5, skipped: false });
    const state = new Map(
      (
        await t.rows(
          `SELECT Id, CONCAT(CustomerName, '|', CustomerMobile, '|', CustomerEmail) AS contact
             FROM dbo.SeatHold WHERE TenantId = :t`,
        )
      ).map((r) => [Number(r.Id), r.contact]),
    );
    const of = (holds) => Object.fromEntries(Object.entries(holds).map(([k, id]) => [k, state.get(id)]));
    const all = (holds, contact) => Object.fromEntries(Object.keys(holds).map((k) => [k, contact]));
    expect(of(blanked)).toEqual(all(blanked, '||'));
    expect(of(kept)).toEqual(all(kept, 'Asha|9000000000|a@example.test'));
    expect(await purge(job)).toMatchObject({ blanked: 0, skipped: false });
  });
});
