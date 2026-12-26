'use strict';
// A73: the jobs are plain modules with unit tests; server.js hands them to bootService (D127).
jest.mock('@cbp/db', () => {
  const calls = [];
  const state = { results: [] };
  return {
    __calls: calls,
    __state: state,
    QueryTypes: { SELECT: 'SELECT' },
    withSystemContext: jest.fn((reason, fn) => fn()),
    withDeadlockRetry: jest.fn((fn) => fn()),
    getSequelize: () => ({
      query: async (sql, opts) => {
        calls.push({ sql, opts });
        return [state.results.shift()];
      },
    }),
  };
});

const db = require('@cbp/db');
const { purge, purgeJobs, PURGES } = require('../src/jobs/purge');
const { bookingJobs } = require('../src/jobs');
const { moneyJobs } = require('../src/jobs/payments');
const { env } = require('./helpers');

beforeEach(() => {
  db.__calls.length = 0;
  db.__state.results = [];
});

describe('purge (A5.7, A59)', () => {
  test('batches until a short batch; each batch is its own system transaction with the batch size bound', async () => {
    db.__state.results = [
      { locked: 0, deleted: 2 },
      { locked: 0, deleted: 2 },
      { locked: 0, deleted: 1 },
    ];
    const out = await purge(PURGES[0], { batchSize: 2 });
    expect(out).toEqual({ deleted: 5, batches: 3, skipped: false });
    expect(db.withSystemContext).toHaveBeenCalledTimes(3);
    expect(db.withSystemContext).toHaveBeenCalledWith('job:purgeIdempotencyKeys', expect.any(Function));
    expect(db.__calls.every((c) => c.opts.bind.batch === 2)).toBe(true);
  });

  test('another instance holds the lock → skipped, nothing deleted; maxBatches bounds one run', async () => {
    db.__state.results = [{ locked: -1, deleted: 0 }];
    expect(await purge(PURGES[1])).toEqual({ deleted: 0, batches: 0, skipped: true });
    db.__state.results = [
      { locked: 1, deleted: 3 },
      { locked: 1, deleted: 3 },
    ];
    expect(await purge(PURGES[2], { batchSize: 3, maxBatches: 2 })).toEqual({
      deleted: 6,
      batches: 2,
      skipped: false,
    });
  });

  test('every purge is a static, lock-guarded, TOP-bounded statement; PENDING email is never purged', () => {
    expect(PURGES.map((p) => p.name)).toEqual([
      'purgeIdempotencyKeys',
      'purgeRefreshTokens',
      'purgePasswordResetTokens',
      'purgeEmailOutbox',
      'purgeWebhookEvents',
      'purgeGuestSessions',
      'blankHoldContacts',
    ]);
    for (const { sql } of PURGES) {
      expect(sql).toMatch(/sp_getapplock[^;]*@LockOwner = 'Transaction', @LockTimeout = 0;/);
      expect(sql).toMatch(/(DELETE|SELECT|UPDATE) TOP \(\$batch\)/);
      expect(sql).not.toMatch(/\$\{/);
    }
    expect(PURGES[3].sql).toMatch(/Status IN \('SENT', 'FAILED', 'SKIPPED'\)/);
    // the links into the batch are cleared before its rows go (self-FK)
    expect(PURGES[1].sql).toMatch(/SET ReplacedById = NULL WHERE ReplacedById IN [^;]*;\s*DELETE FROM/);
    const HOUR = 60 * 60 * 1000;
    expect(purgeJobs().map((j) => j.intervalMs)).toEqual([HOUR, ...Array(6).fill(24 * HOUR)]);
    expect(bookingJobs(env).map((j) => j.name)).toEqual([
      'releaseExpiredHolds',
      'finishWebhooks',
      'reconcilePayments',
      'sendRefunds',
      'queueEmails',
      'sendEmails',
      ...PURGES.map((p) => p.name),
    ]);
  });

  test('contact details: blanked, never deleted, and only of holds that ended without a booking', async () => {
    const def = PURGES.find((p) => p.name === 'blankHoldContacts');
    expect(def.sql).not.toMatch(/DELETE/);
    expect(def.sql).toMatch(/h\.Status IN \('RELEASED', 'EXPIRED'\) AND h\.CustomerMobile IS NOT NULL/);
    db.__state.results = [{ locked: 0, blanked: 3 }];
    expect(await purge(def)).toEqual({ blanked: 3, batches: 1, skipped: false });
  });

  test('expired holds: every 30 seconds, for every company, in batches of 500 and at most 20 a run', async () => {
    const [job] = bookingJobs(env);
    expect(job.intervalMs).toBe(30 * 1000);
    db.__state.results = Array.from({ length: 21 }, () => ({ locked: 0, expired: 500 }));
    expect(await job.run()).toEqual({ expired: 10000, batches: 20, skipped: false });
    expect(db.__calls[0].opts.bind).toEqual({ showId: null, tenantId: null, batch: 500 });
    expect(db.__calls[0].sql).toMatch(/sp_getapplock[^;]*@LockOwner = 'Transaction', @LockTimeout = 0;/);
  });

  test('messages and payments are checked every 30 seconds, refunds sent every minute', async () => {
    const jobs = {
      finishWebhooks: jest.fn(async () => 'finished'),
      reconcilePayments: jest.fn(async () => 'checked'),
      sendRefunds: jest.fn(async () => 'sent'),
    };
    const [finish, check, send] = moneyJobs(env, jobs);
    expect([finish, check, send].map((j) => j.intervalMs)).toEqual([30 * 1000, 30 * 1000, 60 * 1000]);
    expect([await finish.run(), await check.run(), await send.run()]).toEqual([
      'finished',
      'checked',
      'sent',
    ]);
  });

  test('emails: queued and sent every 15 seconds; without a mail server late ones are skipped and none is sent', async () => {
    const [queue, send] = bookingJobs(env).filter((j) => /Emails$/.test(j.name));
    expect([queue.intervalMs, send.intervalMs]).toEqual([15 * 1000, 15 * 1000]);
    db.__state.results = [
      { locked: 0, seen: 3 },
      { locked: 0, seen: 1 },
      { locked: 0, late: 2 },
    ];
    expect(await queue.run()).toEqual({ bookings: 3, refunds: 1 });
    expect(await send.run()).toEqual({ late: 2, done: 0, failed: 0 });
    expect(db.__calls).toHaveLength(3);
    for (const { sql } of db.__calls)
      expect(sql).toMatch(/sp_getapplock[^;]*@LockOwner = 'Transaction', @LockTimeout = 0;/);
  });

  test('a purge job runs its purge', async () => {
    db.__state.results = [{ locked: 0, deleted: 0 }];
    expect(await purgeJobs()[0].run()).toEqual({ deleted: 0, batches: 1, skipped: false });
  });
});
