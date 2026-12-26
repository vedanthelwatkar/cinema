'use strict';
// The bookings screen's API on real SQL Server (docs/backoffice.md → Bookings and refunds): search, details, failed
// refunds and what staff do about them, payments that need attention; another company and other cinemas see nothing.
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { randomUUID } = require('node:crypto');
const { closeDb, getModels, getSequelize, withSystemContext, withTransaction } = require('@cbp/db');
const { startQueryCounter } = require('@cbp/db/test/queryCounter');
const { coreSetup, GOLD_PAISE } = require('../../../packages/booking-core/tests/coreSetup');
const { sql } = require('./intSetup');

const API = '/api/admin';
const MOBILE = '9876543210';
const GONE = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const PASSWORD = 'seeded user passphrase';
let t;
let show;
let config;
let web;
let here;
let elsewhere;
let accountant;
let boxOffice;
let seat = 0;

const get = (path, query = {}, auth = t.A.auth) =>
  request(t.app).get(`${API}${path}`).query(query).set('Authorization', auth);
const act = (path, body, { auth = t.A.auth, key = randomUUID() } = {}) =>
  request(t.app).post(`${API}${path}`).set('Authorization', auth).set('Idempotency-Key', key).send(body);

async function staff(role, cinemaIds = []) {
  const email = `${role.replace('_', '-')}-${randomUUID()}@example.test`;
  await withSystemContext('test:seed-booking-staff', async () => {
    const [u] = await sql(
      `INSERT INTO dbo.[User] (TenantId, Email, PasswordHash, Name) OUTPUT INSERTED.Id AS id VALUES (:t, :e, :h, 'Seeded')`,
      { t: t.A.id, e: email, h: bcrypt.hashSync(PASSWORD, 4) },
    );
    await sql(
      `INSERT INTO dbo.UserRole (TenantId, UserId, RoleId)
       SELECT :t, :u, r.Id FROM dbo.Role r WHERE r.TenantId = :t AND r.Name = :role AND r.IsSystem = 1`,
      { t: t.A.id, u: u.id, role },
    );
    for (const c of cinemaIds)
      await sql('INSERT INTO dbo.UserCinema (TenantId, UserId, CinemaId) VALUES (:t, :u, :c)', {
        t: t.A.id,
        u: u.id,
        c,
      });
  });
  return t.login(email, PASSWORD);
}

const capture = () => ({
  gatewayPaymentId: randomUUID(),
  amountPaise: GOLD_PAISE,
  refundedPaise: 0,
  refundPendingPaise: 0,
  currency: 'INR',
  method: 'upi',
  capturedAtUtc: new Date().toISOString(),
  offerIds: [],
});

/** A held seat of a customer, and its payment at the gateway. */
async function start(environment = config.sandbox) {
  seat += 1;
  const held = await t.booking.hold(t.ctx, web, { showId: show.id, seatIds: t.ids(`A${seat}`) });
  const [{ Id: holdId }] = await t.rows(
    `UPDATE dbo.SeatHold SET CustomerName = N'Asha', CustomerMobile = :mobile, CustomerEmail = N'asha@example.test'
      OUTPUT INSERTED.Id WHERE TenantId = :t AND PublicId = :id`,
    { id: held.id, mobile: MOBILE },
  );
  const orderId = randomUUID();
  const payment = await withTransaction(t.ctx, () =>
    getModels().Payment.create({
      TenantId: t.ctx.tenantId,
      HoldId: holdId,
      Provider: 'CASHFREE',
      PaymentGatewayConfigId: environment,
      Status: 'PENDING',
      GatewayOrderId: orderId,
      Currency: 'INR',
      AmountPaise: GOLD_PAISE,
      OrderExpiresAtUtc: new Date(Date.now() + 900e3),
      NextCheckAtUtc: new Date(Date.now() + 180e3),
    }),
  );
  return { id: payment.Id, holdId, orderId };
}
const settle = (payment, ...captures) =>
  t.booking.settle(t.ctx, payment.id, { status: 'CLOSED', gatewayOrderId: payment.orderId, captures });

/** Paid twice: one ticket, and a refund that the gateway has refused. @returns the refund's row */
async function paidTwice(environment) {
  const payment = await start(environment);
  await settle(payment, capture(), capture());
  const [refund] = await t.rows(
    `UPDATE r SET Status = 'FAILED', NextAttemptAtUtc = NULL, GatewayRefundId = 'old', LastError = N'refused'
     OUTPUT INSERTED.Id, INSERTED.PublicId
       FROM dbo.Refund r JOIN dbo.Payment p ON p.TenantId = r.TenantId AND p.Id = r.PaymentId
      WHERE r.TenantId = :t AND p.HoldId = :holdId`,
    { holdId: payment.holdId },
  );
  return refund;
}
const stored = async (refund) =>
  (await t.rows('SELECT * FROM dbo.Refund WHERE TenantId = :t AND Id = :id', { id: refund.Id }))[0];
const audits = (refund) =>
  t.rows(
    "SELECT Action, UserId, BeforeJson, AfterJson, RequestId FROM dbo.AuditLog WHERE TenantId = :t AND Entity = 'refund' AND EntityId = :id",
    { id: refund.PublicId },
  );

beforeAll(async () => {
  t = await coreSetup();
  web = await t.partner('ONLINE');
  show = await t.openShow();
  const first = await t.call('get', `/cinemas/${t.cinemaId}`);
  const other = await t.call('post', '/cinemas', {
    companyId: first.companyId,
    code: 'CORE2',
    name: 'Other Cinema',
    addressLine1: 'Main Road',
    stateId: first.stateId,
    cityId: first.cityId,
    timeZoneId: first.timeZoneId,
  });
  here = await staff('cinema_manager', [t.cinemaId]);
  elsewhere = await staff('cinema_manager', [other.id]);
  accountant = await staff('accountant');
  boxOffice = await staff('box_office', [t.cinemaId]);
  const account = async (Environment) =>
    (
      await withTransaction(t.ctx, () =>
        getModels().PaymentGatewayConfig.create({
          TenantId: t.ctx.tenantId,
          Provider: 'CASHFREE',
          Environment,
          MerchantId: randomUUID(),
          SecretEncrypted: 'gcm2:0a1b2c3d:c2VhbGVk',
        }),
      )
    ).Id;
  config = { sandbox: await account('SANDBOX'), production: await account('PRODUCTION') };
  await paidTwice();
  await paidTwice();
});
afterAll(() => closeDb());

test('search by mobile, by show and by code; newest first, a page at a time', async () => {
  const all = (await get('/bookings', { mobile: MOBILE })).body;
  expect(all).toMatchObject({ total: 2, page: 1, pageSize: 25 });
  const [newest, oldest] = all.items;
  expect(newest.confirmedAtUtc >= oldest.confirmedAtUtc).toBe(true);
  expect(newest).toMatchObject({
    status: 'CONFIRMED',
    seatCount: 1,
    totalPaise: GOLD_PAISE,
    customer: { name: 'Asha', mobile: MOBILE, email: 'asha@example.test' },
    show: { id: show.id, cinemaId: t.cinemaId, cinema: 'Core Cinema', timeZone: 'Asia/Kolkata' },
  });
  expect((await get('/bookings', { mobile: MOBILE, showId: show.id })).body).toEqual(all);
  expect((await get('/bookings', { bookingCode: oldest.bookingCode.toLowerCase() })).body.items).toEqual([
    oldest,
  ]);
  expect((await get('/bookings', { showId: show.id, page: 2, pageSize: 1 })).body).toMatchObject({
    total: 2,
    items: [{ id: oldest.id }],
  });
  // Past the end, and nothing found.
  expect((await get('/bookings', { showId: show.id, page: 9 })).body).toMatchObject({ total: 2, items: [] });
  expect((await get('/bookings', { mobile: '9000000000' })).body).toMatchObject({ total: 0, items: [] });
  expect((await get('/bookings', { mobile: MOBILE, status: 'CANCELLED' })).body.total).toBe(0);
});

test('details: seats, every payment, and the refund of the second one', async () => {
  const [found] = (await get('/bookings', { mobile: MOBILE })).body.items;
  const { body } = await get(`/bookings/${found.id}`);
  expect(body).toMatchObject({ ...found, seller: { legalName: 'Core Co' }, cancelledAtUtc: null });
  expect(body.seats).toHaveLength(1);
  expect(body.seats[0]).toMatchObject({ category: 'Gold', payablePaise: GOLD_PAISE });
  const { breakup } = body.seats[0];
  expect(Object.values(breakup).reduce((a, b) => a + b, 0)).toBe(GOLD_PAISE);
  expect(body.payments.map((p) => [p.outcome, p.reason, p.refund?.status])).toEqual([
    ['BOOKED', null, undefined],
    ['REFUND_DUE', 'DUPLICATE_CAPTURE', 'FAILED'],
  ]);
  expect((await get(`/bookings/${GONE}`)).status).toBe(404);
});

test('other cinemas and other companies: nothing in a list, 404 for one, and nothing changes', async () => {
  const [booking] = (await get('/bookings', { mobile: MOBILE })).body.items;
  const refund = await paidTwice();
  const before = await stored(refund);
  for (const auth of [elsewhere, t.B.auth]) {
    expect((await get('/bookings', { mobile: MOBILE }, auth)).body).toMatchObject({ total: 0, items: [] });
    expect((await get('/bookings', { showId: show.id }, auth)).body.total).toBe(0);
    expect((await get('/bookings', { bookingCode: booking.bookingCode }, auth)).body.total).toBe(0);
    expect((await get('/refunds', {}, auth)).body).toMatchObject({ total: 0, items: [] });
    expect((await get(`/bookings/${booking.id}`, {}, auth)).status).toBe(404);
    for (const [verb, body] of [
      ['retry', { attempt: 1 }],
      ['settle-outside', { attempt: 1, reference: 'UTR 123' }],
    ])
      expect((await act(`/refunds/${refund.PublicId}/${verb}`, body, { auth })).status).toBe(404);
  }
  expect(await stored(refund)).toEqual(before);
  expect(await audits(refund)).toEqual([]);
  // The manager of this cinema sees them.
  expect((await get(`/bookings/${booking.id}`, {}, here)).status).toBe(200);
  expect((await get('/refunds', {}, here)).body.items.map((r) => r.id)).toContain(refund.PublicId);
});

test('who may only read sees short contact details; the box office has no refunds', async () => {
  const [booking] = (await get('/bookings', { mobile: MOBILE }, accountant)).body.items;
  expect(booking.customer).toEqual({ name: 'Asha', mobile: '••••••3210', email: 'a•••@example.test' });
  expect((await get(`/bookings/${booking.id}`, {}, accountant)).body.customer).toEqual(booking.customer);
  // The accountant settles refunds, and may have to call.
  expect((await get('/refunds', {}, accountant)).body.items[0].customer.mobile).toBe(MOBILE);
  expect((await get('/bookings', { mobile: MOBILE }, boxOffice)).body.items[0].customer.mobile).toBe(MOBILE);
  const refund = await paidTwice();
  const refused = await Promise.all([
    get('/refunds', {}, boxOffice),
    get('/payments/needing-attention', {}, boxOffice),
    act(`/refunds/${refund.PublicId}/retry`, { attempt: 1 }, { auth: boxOffice }),
    act(
      `/refunds/${refund.PublicId}/settle-outside`,
      { attempt: 1, reference: 'UTR 1' },
      { auth: boxOffice },
    ),
  ]);
  expect(refused.map((r) => r.status)).toEqual([403, 403, 403, 403]);
  expect((await stored(refund)).Status).toBe('FAILED');
});

test('try again: a new attempt that is due now, once, with an audit entry', async () => {
  const refund = await paidTwice();
  const listed = (await get('/refunds')).body.items.find((r) => r.id === refund.PublicId);
  expect(listed).toMatchObject({
    status: 'FAILED',
    attempt: 1,
    amountPaise: GOLD_PAISE,
    reason: 'DUPLICATE_CAPTURE',
    canRetry: true,
    booking: { bookingCode: expect.any(String) },
    customer: { mobile: MOBILE },
    show: { id: show.id },
  });
  const key = randomUUID();
  const path = `/refunds/${refund.PublicId}/retry`;
  const done = await act(path, { attempt: 1 }, { key });
  expect([done.status, done.body]).toEqual([200, { id: refund.PublicId, status: 'PENDING', attempt: 2 }]);
  // The same click again gets the same answer; another click is told that it is decided.
  const replay = await act(path, { attempt: 1 }, { key });
  expect([replay.status, replay.body]).toEqual([200, done.body]);
  for (const attempt of [1, 2]) {
    const late = await act(path, { attempt });
    expect([late.status, late.body.error.details]).toEqual([409, { reason: 'REFUND_CHANGED' }]);
  }
  expect(await stored(refund)).toMatchObject({
    Status: 'PENDING',
    Attempt: 2,
    GatewayRefundId: null,
    LastError: null,
    FailedTries: 0,
  });
  expect((await stored(refund)).NextAttemptAtUtc).not.toBeNull();
  const [entry, ...more] = await audits(refund);
  expect(more).toEqual([]);
  expect(entry).toMatchObject({
    Action: 'REFUND_RETRIED',
    UserId: t.A.adminId,
    RequestId: done.headers['x-request-id'],
  });
  expect(JSON.parse(entry.AfterJson)).toEqual({ status: 'PENDING', attempt: 2 });
});

test('a refund that is still tried needs attention from the fifth failed try, but nobody decides about it', async () => {
  const refund = await paidTwice();
  const listed = async (query) =>
    (await get('/refunds', query)).body.items.some((r) => r.id === refund.PublicId);
  for (const [status, tries, seen] of [
    ['PENDING', 4, false],
    ['PENDING', 5, true],
    ['SENT', 5, true],
  ]) {
    await t.rows(
      'UPDATE dbo.Refund SET Status = :status, FailedTries = :tries, NextAttemptAtUtc = DATEADD(HOUR, 1, SYSUTCDATETIME()) WHERE TenantId = :t AND Id = :id',
      { id: refund.Id, status, tries },
    );
    expect(await listed({})).toBe(seen);
    expect(await listed({ status })).toBe(true);
    expect(await listed({ status: 'FAILED' })).toBe(false);
  }
  expect((await act(`/refunds/${refund.PublicId}/retry`, { attempt: 1 })).status).toBe(409);
});

test('settled outside: only from FAILED, with a reference and an audit entry; final', async () => {
  const refund = await paidTwice();
  const path = `/refunds/${refund.PublicId}/settle-outside`;
  const said = { attempt: 1, reference: 'UTR 4411' };
  // On its way: the customer would be paid twice.
  for (const status of ['PENDING', 'SENT']) {
    await t.rows(
      'UPDATE dbo.Refund SET Status = :status, NextAttemptAtUtc = DATEADD(HOUR, 1, SYSUTCDATETIME()) WHERE TenantId = :t AND Id = :id',
      { id: refund.Id, status },
    );
    expect((await act(path, said)).status).toBe(409);
    expect((await stored(refund)).Status).toBe(status);
  }
  await t.rows(
    "UPDATE dbo.Refund SET Status = 'FAILED', NextAttemptAtUtc = NULL WHERE TenantId = :t AND Id = :id",
    { id: refund.Id },
  );
  expect(await audits(refund)).toEqual([]);
  expect((await act(path, { attempt: 1 })).status).toBe(400);
  expect((await act(path, { ...said, attempt: 2 })).status).toBe(409);

  const done = await act(path, said, { auth: here });
  expect([done.status, done.body.status]).toEqual([200, 'SETTLED_OUTSIDE']);
  const row = await stored(refund);
  expect(row).toMatchObject({ Status: 'SETTLED_OUTSIDE', SettledOutsideRef: 'UTR 4411' });
  expect([row.SettledOutsideBy === null, row.CompletedAtUtc === null]).toEqual([false, false]);
  const [entry] = await audits(refund);
  expect([entry.Action, entry.UserId]).toEqual(['REFUND_SETTLED_OUTSIDE', row.SettledOutsideBy]);
  expect(JSON.parse(entry.AfterJson)).toMatchObject({ reference: 'UTR 4411' });
  expect((await act(`/refunds/${refund.PublicId}/retry`, { attempt: 1 })).status).toBe(409);
  const outside = (await get('/refunds', { status: 'SETTLED_OUTSIDE' })).body.items;
  expect(outside).toMatchObject([{ id: refund.PublicId, settledOutsideRef: 'UTR 4411', canRetry: false }]);
});

test('try again and settled outside at the same moment: one of them', async () => {
  const refund = await paidTwice();
  const both = await Promise.all([
    act(`/refunds/${refund.PublicId}/retry`, { attempt: 1 }),
    act(`/refunds/${refund.PublicId}/settle-outside`, { attempt: 1, reference: 'UTR 77' }),
  ]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await audits(refund)).toHaveLength(1);
});

test('an account of the other environment: never sent from here, but it can be settled outside', async () => {
  const refund = await paidTwice(config.production);
  const listed = (await get('/refunds')).body.items.find((r) => r.id === refund.PublicId);
  expect(listed.canRetry).toBe(false);
  const res = await act(`/refunds/${refund.PublicId}/retry`, { attempt: 1 });
  expect([res.status, res.body.error.details]).toEqual([409, { reason: 'OTHER_ENVIRONMENT' }]);
  expect((await stored(refund)).Status).toBe('FAILED');
  const done = await act(`/refunds/${refund.PublicId}/settle-outside`, { attempt: 1, reference: 'UTR 78' });
  expect(done.status).toBe(200);
});

test('payments that need attention: from the fifth failed try, until they are settled', async () => {
  // The first show has only ten single gold seats.
  show = await t.openShow();
  seat = 0;
  const [one, two, fine] = [await start(), await start(), await start()];
  const failed = (payment, tries) =>
    t.rows('UPDATE dbo.Payment SET FailedTries = :tries WHERE TenantId = :t AND Id = :id', {
      id: payment.id,
      tries,
    });
  await failed(one, 5);
  await failed(two, 9);
  await failed(fine, 4);
  const list = async (auth) => (await get('/payments/needing-attention', {}, auth)).body;
  const seen = await list();
  expect(seen.total).toBe(2);
  expect(seen.items.map((p) => [p.gatewayOrderId, p.failedTries, p.isMoneySeen])).toEqual([
    [two.orderId, 9, false],
    [one.orderId, 5, false],
  ]);
  expect(seen.items[0]).toMatchObject({ booking: null, customer: { mobile: MOBILE }, show: { id: show.id } });
  expect((await list(here)).total).toBe(2);
  for (const auth of [elsewhere, t.B.auth]) expect(await list(auth)).toMatchObject({ total: 0, items: [] });

  for (const path of ['/bookings', '/refunds', '/payments/needing-attention']) {
    const statements = async (pageSize) => {
      const counter = startQueryCounter(getSequelize());
      try {
        const res = await get(path, { pageSize, ...(path === '/bookings' ? { mobile: MOBILE } : {}) });
        expect(res.body.items.length > 1).toBe(pageSize > 1);
        return counter.count;
      } finally {
        counter.stop();
      }
    };
    expect(await statements(100)).toBe(await statements(1));
  }

  await settle(one, capture());
  expect((await list()).items.map((p) => p.gatewayOrderId)).toEqual([two.orderId]);
});
