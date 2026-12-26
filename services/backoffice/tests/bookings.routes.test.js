'use strict';
// Bookings, refunds and payments through the real app over the fake database: who may call them, what is refused, and
// what the statements are given. What the statements find: bookings.int.test.js.
jest.mock('@cbp/db', () => require('./fakeDb').createFakeDb({}));
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn(async () => {}) }));

const request = require('supertest');
const { randomUUID } = require('node:crypto');
const db = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { makeApp, bearer, refused, withPrincipal, ADMIN_A, BOX_A } = require('./helpers');

const ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const NOW = new Date('2026-12-26T10:00:00Z');
const base = {
  Total: 1,
  PublicId: ID,
  Status: 'FAILED',
  CustomerName: 'Asha',
  CustomerMobile: '9876543210',
  CustomerEmail: 'asha@example.test',
  ShowId: 7,
  CinemaId: 100,
  Cinema: 'Core',
  TimeZone: 'Asia/Kolkata',
  Screen: 'S1',
  Title: 'Film',
  StartsAtUtc: NOW,
};
const refundRow = {
  ...base,
  Attempt: 1,
  AmountPaise: '20000',
  FailedTries: 0,
  OutcomeReason: 'SHOW_OVER',
  IsOurs: 1,
  BookingId: null,
  CreatedAtUtc: NOW,
  UpdatedAtUtc: NOW,
  CompletedAtUtc: null,
};

let app;
let answers;
let binds;
beforeEach(() => {
  answers = { list: [refundRow], refund: [{ Id: 5, PublicId: ID, Environment: 'SANDBOX' }], changed: 1 };
  binds = [];
  audit.mockClear();
  db.__setSql((sql, { bind }) => {
    if (sql.includes('INSERT INTO dbo.IdempotencyKey')) return [{ id: 1 }];
    if (sql.includes('UPDATE dbo.IdempotencyKey')) return [undefined, 1];
    if (sql.includes('IdempotencyKey')) return [{ Id: 1 }];
    binds.push(bind);
    if (sql.includes('UPDATE dbo.Refund')) return [{ n: answers.changed }];
    return sql.includes('a.Environment\n') ? answers.refund : answers.list;
  });
  app = makeApp();
});

const get = (path, p = ADMIN_A) => request(app).get(`/api/admin${path}`).set('Authorization', bearer(p));
const act = (verb, body, { p = ADMIN_A, key = randomUUID() } = {}) => {
  const req = request(app).post(`/api/admin/refunds/${ID}/${verb}`).set('Authorization', bearer(p));
  return (key ? req.set('Idempotency-Key', key) : req).send(body);
};

test('a search needs a mobile number, a code or a show, each as it is stored', async () => {
  for (const [query, path] of [
    ['', 'query'],
    ['?status=CONFIRMED', 'query'],
    ['?mobile=12345', 'query.mobile'],
    ['?mobile=%2B919876543210', 'query.mobile'],
    ['?bookingCode=ABC', 'query.bookingCode'],
    ['?bookingCode=ABCDEFGHIO', 'query.bookingCode'],
    ['?showId=0', 'query.showId'],
    ['?showId=1&status=PAID', 'query.status'],
    ['?showId=1&pageSize=101', 'query.pageSize'],
  ]) {
    const error = refused(await get(`/bookings${query}`), 400);
    expect([query, error.details[0].path]).toEqual([query, path]);
  }
  refused(await get('/bookings/12'), 400);
  expect(binds).toEqual([]);
  answers.list = [{ Total: 0, PublicId: null }];
  const res = await get('/bookings?bookingCode=%20abcdefghjk&page=3&pageSize=10');
  expect(res.body).toEqual({ items: [], page: 3, pageSize: 10, total: 0 });
  expect(binds).toEqual([
    {
      tenantId: 10,
      cinemaIds: null,
      skip: 20,
      take: 10,
      mobile: null,
      bookingCode: 'ABCDEFGHJK',
      showId: null,
      status: null,
    },
  ]);
});

test('every statement gets the caller’s cinemas; none at all when they have none', async () => {
  for (const cinemaIds of [[100, 200], []])
    await withPrincipal(ADMIN_A, { cinemaIds }, async () => {
      binds = [];
      for (const path of ['/bookings?showId=7', '/refunds', '/payments/needing-attention'])
        expect((await get(path)).status).toBe(200);
      await get(`/bookings/${ID}`);
      await act('retry', { attempt: 1 });
      const scoped = binds.filter((b) => 'cinemaIds' in b);
      expect(scoped).toHaveLength(5);
      expect(new Set(scoped.map((b) => b.cinemaIds))).toEqual(new Set([JSON.stringify(cinemaIds)]));
    });
});

test('contact details are short for those who only read', async () => {
  const whole = { name: 'Asha', mobile: '9876543210', email: 'asha@example.test' };
  const short = { name: 'Asha', mobile: '••••••3210', email: 'a•••@example.test' };
  expect((await get('/refunds')).body.items[0].customer).toEqual(whole);
  // The edit right of the other module doesn't count.
  const permissions = { Refunds: ['read'], Bookings: ['read', 'edit'] };
  await withPrincipal(ADMIN_A, { permissions }, async () => {
    expect((await get('/refunds')).body.items[0].customer).toEqual(short);
    expect((await get('/payments/needing-attention')).body.items[0].customer).toEqual(short);
    expect((await get('/bookings?showId=7')).body.items[0].customer).toEqual(whole);
  });
});

test('refunds: what needs attention if nothing is asked; the box office may not', async () => {
  const res = await get('/refunds');
  expect(res.body.items[0]).toMatchObject({ amountPaise: 20000, canRetry: true, booking: null });
  expect(binds[0]).toMatchObject({ status: null, environment: 'SANDBOX' });
  refused(await get('/refunds?status=LOST'), 400);
  for (const path of ['/refunds', '/payments/needing-attention']) refused(await get(path, BOX_A), 403);
  refused(await act('retry', { attempt: 1 }, { p: BOX_A }), 403);
  await withPrincipal(ADMIN_A, { permissions: { Refunds: ['read', 'create'] } }, async () => {
    refused(await act('retry', { attempt: 1 }), 403);
    refused(await act('settle-outside', { attempt: 1, reference: 'UTR 1' }), 403);
  });
});

test('a decision names the attempt that was seen, and is audited', async () => {
  const retried = await act('retry', { attempt: 1 });
  expect(retried.body).toEqual({ id: ID, status: 'PENDING', attempt: 2 });
  const settled = await act('settle-outside', { attempt: 1, reference: '  UTR 4411 ' });
  expect(settled.body).toEqual({ id: ID, status: 'SETTLED_OUTSIDE', attempt: 1 });
  expect(binds[3]).toEqual({ tenantId: 10, refundId: 5, attempt: 1, reference: 'UTR 4411', userId: 1 });
  expect(audit.mock.calls.map(([, entry]) => entry)).toEqual([
    {
      action: 'REFUND_RETRIED',
      entity: 'refund',
      entityId: ID,
      before: { status: 'FAILED', attempt: 1 },
      after: { status: 'PENDING', attempt: 2 },
    },
    {
      action: 'REFUND_SETTLED_OUTSIDE',
      entity: 'refund',
      entityId: ID,
      before: { status: 'FAILED', attempt: 1 },
      after: { status: 'SETTLED_OUTSIDE', attempt: 1, reference: 'UTR 4411' },
    },
  ]);
});

test('what is refused changes nothing and leaves no audit entry', async () => {
  for (const [verb, body] of [
    ['retry', {}],
    ['retry', { attempt: 0 }],
    ['settle-outside', { attempt: 1 }],
    ['settle-outside', { attempt: 1, reference: '  ' }],
    ['settle-outside', { attempt: 1, reference: '---' }],
    ['settle-outside', { attempt: 1, reference: 'a\nb c' }],
    ['settle-outside', { attempt: 1, reference: 'x'.repeat(101) }],
  ])
    refused(await act(verb, body), 400);
  refused(await act('retry', { attempt: 1 }, { key: null }), 400);
  expect(binds).toEqual([]);

  answers.changed = 0;
  expect(refused(await act('retry', { attempt: 1 }), 409).details).toEqual({ reason: 'REFUND_CHANGED' });
  refused(await act('settle-outside', { attempt: 1, reference: 'UTR 1' }), 409);
  answers.refund = [{ Id: 5, PublicId: ID, Environment: 'PRODUCTION' }];
  binds = [];
  expect(refused(await act('retry', { attempt: 1 }), 409).details).toEqual({ reason: 'OTHER_ENVIRONMENT' });
  expect(binds).toHaveLength(1);
  answers.refund = [];
  refused(await act('retry', { attempt: 1 }), 404);
  refused(await act('settle-outside', { attempt: 1, reference: 'UTR 1' }), 404);
  expect(audit).not.toHaveBeenCalled();
});
