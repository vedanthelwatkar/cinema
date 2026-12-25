'use strict';
// The order of the steps of settle and what each failure leads to, without a database. What the statements do is
// tested on SQL Server in settle.int.test.js.
jest.mock('@cbp/db', () => ({
  withDetachedTransaction: jest.fn((ctx, fn) => fn()),
  withDeadlockRetry: jest.fn((fn) => fn()),
  currentTransaction: jest.fn(),
}));
jest.mock('../src/query', () => ({ rows: jest.fn(), count: jest.fn() }));
jest.mock('../src/showRules', () => ({ lockShow: jest.fn() }));
jest.mock('../src/release', () => ({ endHold: jest.fn() }));
jest.mock('../src/confirm', () => ({
  confirm: jest.fn(),
  NoBookingError: class extends Error {
    constructor(outcome) {
      super(outcome);
      this.outcome = outcome;
    }
  },
}));

const db = require('@cbp/db');
const { logger } = require('@cbp/common/logger');
const query = require('../src/query');
const { endHold } = require('../src/release');
const { confirm, NoBookingError } = require('../src/confirm');
const { settle } = require('../src/settle');

const STEPS = [
  ['note', 'SET CaptureSeenAtUtc'],
  ['found', "Status = 'PENDING', GatewayOrderId"],
  ['close', "THEN 'EXPIRED' ELSE 'FAILED'"],
  ['booked', "Outcome = 'BOOKED'"],
  ['due', "Outcome = 'REFUND_DUE', OutcomeReason = $reason"],
  ['duplicates', 'INSERT INTO dbo.Payment'],
  ['refunds', 'INSERT INTO dbo.Refund'],
  ['failed', 'FailedTries + 1'],
  ['lock', 'WITH (UPDLOCK, ROWLOCK)'],
  ['read', 'AS IsExact'],
];
let steps;
let binds;
let payment;
/** What a step answers: a number of rows, or an error to throw. */
let answers;

const capture = (id, extra) => ({
  gatewayPaymentId: id,
  amountPaise: 100,
  refundedPaise: 0,
  refundPendingPaise: 0,
  currency: 'INR',
  method: null,
  capturedAtUtc: null,
  offerIds: [],
  ...extra,
});
const run = (status, ...captures) => settle({ tenantId: 1 }, 7, { status, captures });
const writes = () => steps.filter((s) => s !== 'read' && s !== 'lock');

beforeEach(() => {
  steps = [];
  binds = {};
  answers = {};
  payment = { Id: 7, HoldId: 3, ShowId: 2, Status: 'PENDING', GatewayPaymentId: 'a', IsExact: 1 };
  jest.spyOn(logger, 'warn').mockReturnValue(logger);
  jest.spyOn(logger, 'error').mockReturnValue(logger);
  db.withDetachedTransaction.mockImplementation((ctx, fn) => fn());
  db.withDeadlockRetry.mockImplementation((fn) => fn());
  const step = (sql, bind) => {
    const [name] = STEPS.find(([, text]) => sql.includes(text));
    steps.push(name);
    binds[name] = bind;
    const answer = answers[name] ?? 1;
    if (answer instanceof Error) throw answer;
    if (name === 'note') payment.CaptureSeenAtUtc = new Date();
    if ((name === 'booked' || name === 'due') && answer)
      Object.assign(payment, { Status: 'CAPTURED', Outcome: name === 'due' ? 'REFUND_DUE' : 'BOOKED' });
    return answer;
  };
  query.count.mockImplementation(async (sql, bind) => step(sql, bind));
  query.rows.mockImplementation(async (sql, bind) => {
    const n = step(sql, bind);
    if (sql.includes('AS IsExact')) return payment ? [{ ...payment }] : [];
    return n ? [{ n }] : [];
  });
  confirm.mockImplementation(async (ctx, holdId, record) => {
    await record({ bookingId: '9' });
    return { created: true };
  });
});

test('noted first, then the other captures, and only then the ticket', async () => {
  expect(await run('CLOSED', capture('a'), capture('b'), capture('b'))).toMatchObject({ outcome: 'BOOKED' });
  expect(writes()).toEqual(['note', 'duplicates', 'refunds', 'booked']);
  expect(JSON.parse(binds.duplicates.captures).map((c) => c.gatewayPaymentId)).toEqual(['b']);
  expect(endHold).not.toHaveBeenCalled();
});

test('settled before: only the other captures are looked at', async () => {
  Object.assign(payment, { Status: 'CAPTURED', Outcome: 'BOOKED' });
  answers.duplicates = 0;
  await run('CLOSED', capture('a'), capture('b'));
  expect(writes()).toEqual(['note', 'duplicates']);
  expect(confirm).not.toHaveBeenCalled();
});

test.each([
  ['no booking is possible', () => confirm.mockRejectedValue(new NoBookingError('SEATS_LOST')), 'SEATS_LOST'],
  ['another payment has the booking', () => confirm.mockResolvedValue({ created: false }), 'ALREADY_BOOKED'],
  ['another amount', () => (payment.IsExact = 0), 'AMOUNT_MISMATCH'],
])('%s: the hold ends and the refund is due', async (_, make, reason) => {
  make();
  await run('CLOSED', capture('a'));
  expect(writes()).toEqual(['note', 'due', 'refunds']);
  expect(binds.due.reason).toBe(reason);
  expect(endHold).toHaveBeenCalledTimes(1);
});

test('somebody else settles it first: no error and no refund', async () => {
  answers.booked = 0;
  await run('CLOSED', capture('a'));
  expect(writes().slice(0, 2)).toEqual(['note', 'booked']);
  expect(steps).not.toContain('due');

  steps = [];
  confirm.mockRejectedValue(new NoBookingError('HOLD_ENDED'));
  answers.due = 0;
  await run('CLOSED', capture('a'));
  expect(steps).not.toContain('refunds');
});

test('a refund that isn’t stored rolls its payment back', async () => {
  payment.IsExact = 0;
  answers.refunds = 0;
  await expect(run('CLOSED', capture('a'))).rejects.toThrow('was not stored');
});

describe('a failure', () => {
  const broken = new Error('broken');

  test('in noting: nothing else runs, and it is counted', async () => {
    answers.note = broken;
    await expect(run('CLOSED', capture('a'), capture('b'))).rejects.toBe(broken);
    expect(writes()).toEqual(['note', 'failed']);
    expect(binds.failed.evenSettled).toBe(1);
  });

  test('in the other captures: the ticket is made all the same, and it counts although it is settled', async () => {
    answers.duplicates = broken;
    await expect(run('CLOSED', capture('a'), capture('b'))).rejects.toBe(broken);
    expect(writes()).toEqual(['note', 'duplicates', 'booked', 'failed']);
    expect(binds.failed.evenSettled).toBe(1);
  });

  test('in the confirm: counted unless somebody else has settled it, loud from the fifth on', async () => {
    confirm.mockRejectedValue(broken);
    await expect(run('CLOSED', capture('a'))).rejects.toBe(broken);
    expect(binds.failed.evenSettled).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
    answers.failed = 5;
    await expect(run('CLOSED', capture('a'))).rejects.toBe(broken);
    expect(logger.error).toHaveBeenCalledTimes(1);
    answers.failed = 0;
    await expect(run('CLOSED', capture('a'))).resolves.toBeDefined();
  });

  test('in counting too: the first error is thrown', async () => {
    confirm.mockRejectedValue(broken);
    answers.failed = new Error('second');
    await expect(run('CLOSED', capture('a'))).rejects.toBe(broken);
  });
});

describe('without money', () => {
  test('open: nothing but the id of an order that was found', async () => {
    await run('PENDING');
    expect(writes()).toEqual([]);
    await settle({ tenantId: 1 }, 7, { status: 'PENDING', gatewayOrderId: 'o', captures: [] });
    expect(writes()).toEqual(['found']);
  });

  test('over: the hold ends before the payment; a capture noted meanwhile undoes both', async () => {
    await run('CLOSED');
    expect(endHold).toHaveBeenCalledTimes(1);
    expect(binds.close.notFound).toBe(0);
    answers.close = 0;
    await expect(run('CLOSED')).resolves.toBeDefined();
    payment.Status = 'EXPIRED';
    steps = [];
    await run('CLOSED');
    expect(writes()).toEqual([]);
  });

  test('an order of ours the gateway doesn’t know is told to staff', async () => {
    answers.close = 0;
    await run('NOT_FOUND');
    expect(binds.close.notFound).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('does not know'), { paymentId: 7 });
  });

  test('money was noted before: a failed try, and nothing is closed', async () => {
    payment.CaptureSeenAtUtc = new Date();
    await run('CLOSED');
    expect(writes()).toEqual(['failed']);
    expect(endHold).not.toHaveBeenCalled();
  });
});

test('only the first payment of an order, and never inside a transaction', async () => {
  payment.DuplicateOfId = 1;
  await expect(run('CLOSED')).rejects.toThrow('first payment');
  payment = null;
  await expect(run('CLOSED')).rejects.toThrow('first payment');
  db.currentTransaction.mockReturnValueOnce({});
  await expect(run('CLOSED')).rejects.toThrow('transactions of its own');
});
