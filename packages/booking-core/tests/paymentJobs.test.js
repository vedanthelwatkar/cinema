'use strict';
// How the two payment jobs share out their work and what each answer leads to, without a database. What the statements
// do is tested on SQL Server in payment.int.test.js.
jest.mock('@cbp/db', () => ({
  withTransaction: jest.fn((ctx, fn) => fn()),
  withDetachedTransaction: jest.fn((ctx, fn) => fn()),
  withSystemContext: jest.fn((reason, fn) => fn()),
  withDeadlockRetry: jest.fn((fn) => fn()),
}));
jest.mock('../src/query', () => ({ rows: jest.fn(), count: jest.fn() }));
jest.mock('../src/settle', () => ({ settle: jest.fn() }));

const { withTransaction } = require('@cbp/db');
const { logger } = require('@cbp/common/logger');
const { ServiceBusyError } = require('@cbp/common/errors');
const query = require('../src/query');
const { settle } = require('../src/settle');
const { createPaymentJobs, drain } = require('../src/paymentJobs');

const gateway = { fetchOrderStatus: jest.fn(), fetchRefundStatus: jest.fn(), createRefund: jest.fn() };
const jobs = createPaymentJobs({
  gateways: { of: () => gateway },
  secrets: { credentials: () => ({}) },
  env: { OUTBOUND_TIMEOUT_MS: 10000, PAYMENT_ENVIRONMENT: 'SANDBOX', PAYMENT_SETTLE_SECONDS: 600 },
});
let due;
let next;
let tries;
const isTake = (sql) => sql.includes('OPENJSON($busy)');

beforeEach(() => {
  jest.clearAllMocks();
  [due, next, tries] = [[], [], 1];
  query.rows.mockImplementation(async (sql, bind) => {
    if (isTake(sql)) return due.splice(0, bind.slots);
    next.push(bind);
    return [{ n: tries }];
  });
  query.count.mockResolvedValue(1);
  settle.mockResolvedValue({ status: 'PENDING' });
  jest.spyOn(logger, 'warn').mockReturnValue(logger);
  jest.spyOn(logger, 'error').mockReturnValue(logger);
});
afterAll(() => jest.restoreAllMocks());

describe('sharing out the work', () => {
  test('ten at once, the next one as soon as one is done; a slow one holds up nobody', async () => {
    const left = Array.from({ length: 25 }, (_, i) => ({ id: i, TenantId: 1 + (i % 3) }));
    const rooms = [];
    let finishSlow;
    let most = 0;
    let now = 0;
    const job = drain({
      take: async (room) => {
        rooms.push(room);
        return left.splice(0, room.slots);
      },
      work: async ({ id }) => {
        most = Math.max(most, (now += 1));
        await (id === 0 ? new Promise((resolve) => (finishSlow = resolve)) : new Promise(setImmediate));
        now -= 1;
        if (id === 5) throw new Error('one of them');
      },
    });
    while (left.length || now > 1) await new Promise(setImmediate);
    finishSlow();
    expect(await job).toEqual({ done: 24, failed: 1 });
    expect(most).toBe(10);
    expect(rooms[0]).toEqual({ slots: 10, perCompany: 4, busy: '[]' });
    // Later ones say how many of each company are still being worked on: here only the slow one.
    expect(JSON.parse(rooms.at(-2).busy)).toEqual([{ TenantId: 1, Running: 1 }]);
  });

  test('no new rows after its time; an error while taking waits for what runs', async () => {
    let finished = 0;
    const work = () => new Promise(setImmediate).then(() => (finished += 1));
    const take = jest.fn(async () => [{ TenantId: 1 }]);
    expect(await drain({ take, work }, { runMs: -1 })).toEqual({ done: 0, failed: 0 });
    expect(take).not.toHaveBeenCalled();
    take
      .mockResolvedValueOnce([{ TenantId: 1 }, { TenantId: 1 }])
      .mockRejectedValueOnce(new Error('database'));
    await expect(drain({ take, work })).rejects.toThrow('database');
    expect(finished).toBe(2);
  });
});

describe('checking payments', () => {
  const row = { Id: 7, TenantId: 3, PublicId: 'P', Provider: 'CASHFREE', Lease: 'L' };

  test('what the gateway says is settled in its company, then the next check is set', async () => {
    due = [row];
    const facts = { status: 'CLOSED', captures: [] };
    gateway.fetchOrderStatus.mockResolvedValueOnce(facts);
    expect(await jobs.reconcilePayments()).toEqual({ done: 1, failed: 0 });
    expect(settle).toHaveBeenCalledWith({ tenantId: 3 }, 7, facts);
    expect(next).toEqual([{ tenantId: 3, paymentId: 7, lease: 'L', error: null, settleSeconds: 600 }]);
    expect(query.rows.mock.calls[0][1]).toMatchObject({ leaseSeconds: 40, environment: 'SANDBOX' });
  });

  test('second looks at settled payments: 15 a minute per account, the others wait a minute; open ones always', async () => {
    gateway.fetchOrderStatus.mockResolvedValue({ status: 'CLOSED', captures: [] });
    const many = (n, extra) => Array.from({ length: n }, () => ({ ...row, AccountPublicId: 'A', ...extra }));
    due = [...many(20, { Status: 'CAPTURED' }), ...many(20, { Status: 'PENDING' })];
    due.push(...many(1, { Status: 'CAPTURED', AccountPublicId: 'B' }));
    gateway.fetchOrderStatus.mockClear();
    expect(await jobs.reconcilePayments()).toEqual({ done: 41, failed: 0 });
    expect(gateway.fetchOrderStatus).toHaveBeenCalledTimes(15 + 20 + 1);
    expect(query.count.mock.calls.map(([, bind]) => bind)).toEqual(
      Array(5).fill({ tenantId: 3, paymentId: 7, lease: 'L' }),
    );
  });

  test('a gateway that is away is counted, loud after five times; a settle that failed has counted itself', async () => {
    due = [row];
    gateway.fetchOrderStatus.mockRejectedValue(new ServiceBusyError('away', {}));
    expect(await jobs.reconcilePayments()).toEqual({ done: 0, failed: 1 });
    expect(next).toMatchObject([{ error: 'away' }]);
    expect([logger.warn.mock.calls.length, logger.error.mock.calls.length]).toEqual([1, 0]);
    due = [row];
    tries = 5;
    await jobs.reconcilePayments();
    expect(logger.error).toHaveBeenCalledTimes(1);
    gateway.fetchOrderStatus.mockResolvedValue({ status: 'PENDING', captures: [] });
    settle.mockRejectedValueOnce(new Error('tax'));
    due = [row];
    next = [];
    expect((await jobs.reconcilePayments()).failed).toBe(1);
    expect(next).toEqual([]);
  });
});

describe('sending refunds', () => {
  const row = {
    ...{ Id: 5, TenantId: 3, PublicId: 'R', Status: 'PENDING', Attempt: 2, AmountPaise: '100' },
    ...{ Provider: 'CASHFREE', GatewayOrderId: 'o', GatewayPaymentId: '9' },
  };

  test.each([
    ['PENDING', 'PENDING', 'SENT'],
    ['PENDING', 'SUCCEEDED', 'SUCCEEDED'],
    ['PENDING', 'FAILED', 'FAILED'],
    ['PENDING', 'REFUNDED_OUTSIDE', 'SETTLED_OUTSIDE'],
    ['SENT', 'PENDING', 'SENT'],
    ['SENT', 'NOT_FOUND', 'PENDING'],
  ])('%s, and the gateway says %s: %s', async (Status, status, to) => {
    due = [{ ...row, Status }];
    const [asked, other] =
      Status === 'SENT' ? ['fetchRefundStatus', 'createRefund'] : ['createRefund', 'fetchRefundStatus'];
    gateway[asked].mockResolvedValueOnce({ status, gatewayRefundId: 'g', amountPaise: 90 });
    expect(await jobs.sendRefunds()).toEqual({ done: 1, failed: 0 });
    expect(gateway[other]).not.toHaveBeenCalled();
    expect(gateway[asked].mock.calls[0][0]).toMatchObject({ gatewayOrderId: 'o', refundRef: 'R-2' });
    expect(withTransaction.mock.calls[0][0]).toEqual({ tenantId: 3 });
    expect(query.count.mock.calls[0][1]).toMatchObject({
      ...{ tenantId: 3, refundId: 5, attempt: 2, from: Status, to, gatewayRefundId: 'g', amountPaise: 90 },
      error: to === 'FAILED' ? expect.any(String) : null,
    });
    expect(logger.error).toHaveBeenCalledTimes(['FAILED', 'NOT_FOUND'].includes(status) ? 1 : 0);
  });

  test('one that could not be sent is counted and tried again; an odd answer is loud at once', async () => {
    due = [row];
    gateway.createRefund.mockRejectedValueOnce(new ServiceBusyError('away', {}));
    expect((await jobs.sendRefunds()).failed).toBe(1);
    expect(next).toMatchObject([{ refundId: 5, attempt: 2, from: 'PENDING', error: 'away' }]);
    expect(logger.error).not.toHaveBeenCalled();
    due = [row];
    gateway.createRefund.mockResolvedValueOnce({ status: 'ODD' });
    await jobs.sendRefunds();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(query.count).not.toHaveBeenCalled();
  });
});
