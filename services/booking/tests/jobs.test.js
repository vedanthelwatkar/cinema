'use strict';
// A73: the worker's jobs are plain modules with unit tests; worker.js only boots them.
jest.mock('@cbp/db', () => {
  const calls = [];
  const state = { results: [] };
  return {
    __calls: calls,
    __state: state,
    QueryTypes: { SELECT: 'SELECT' },
    withSystemContext: jest.fn((reason, fn) => fn()),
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
const { createRunner } = require('../src/jobs/runner');
const { bookingJobs } = require('../src/jobs');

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
    expect(db.__calls.every((c) => c.opts.replacements.batch === 2)).toBe(true);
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

  test('every purge is a static, lock-guarded, TOP-bounded DELETE; PENDING email is never purged', () => {
    expect(PURGES.map((p) => p.name)).toEqual([
      'purgeIdempotencyKeys',
      'purgeRefreshTokens',
      'purgePasswordResetTokens',
      'purgeEmailOutbox',
    ]);
    for (const { sql } of PURGES) {
      expect(sql).toMatch(/sp_getapplock[^;]*@LockOwner = 'Transaction', @LockTimeout = 0;/);
      expect(sql).toMatch(/(DELETE|SELECT) TOP \(:batch\)/);
      expect(sql).not.toMatch(/\$\{/);
    }
    expect(PURGES[3].sql).toMatch(/Status IN \('SENT', 'FAILED'\)/);
    // the links into the batch are cleared before its rows go (self-FK)
    expect(PURGES[1].sql).toMatch(/SET ReplacedById = NULL WHERE ReplacedById IN [^;]*;\s*DELETE FROM/);
    const HOUR = 60 * 60 * 1000;
    expect(purgeJobs().map((j) => j.intervalMs)).toEqual([HOUR, 24 * HOUR, 24 * HOUR, 24 * HOUR]);
    expect(bookingJobs().map((j) => j.name)).toEqual(PURGES.map((p) => p.name));
  });

  test('a purge job runs its purge', async () => {
    db.__state.results = [{ locked: 0, deleted: 0 }];
    expect(await purgeJobs()[0].run()).toEqual({ deleted: 0, batches: 1, skipped: false });
  });
});

describe('runner (A73)', () => {
  function fakeTimers() {
    const pending = [];
    return {
      pending,
      setTimeout: (fn, ms) => {
        const h = { fn, ms };
        pending.push(h);
        return h;
      },
      clearTimeout: (h) => {
        const i = pending.indexOf(h);
        if (i >= 0) pending.splice(i, 1);
      },
    };
  }
  const settle = () => new Promise((r) => setImmediate(r));

  test('runs each job at start, logs the result, reschedules on its interval; a failure is logged and rescheduled', async () => {
    const timers = fakeTimers();
    const logger = { info: jest.fn(), error: jest.fn() };
    const ok = { name: 'ok', intervalMs: 1000, run: jest.fn(async () => ({ deleted: 3 })) };
    const bad = { name: 'bad', intervalMs: 500, run: jest.fn(async () => Promise.reject(new Error('x'))) };
    const runner = createRunner({ jobs: [ok, bad], logger, timers });
    runner.start();
    await settle();
    expect(logger.info).toHaveBeenCalledWith('job done', expect.objectContaining({ job: 'ok', deleted: 3 }));
    expect(logger.error).toHaveBeenCalledWith('job failed', expect.objectContaining({ job: 'bad' }));
    expect(timers.pending.map((h) => h.ms).sort()).toEqual([1000, 500].sort());
    timers.pending.shift().fn();
    await settle();
    expect(ok.run.mock.calls.length + bad.run.mock.calls.length).toBe(3);
    await runner.stop();
    expect(timers.pending).toHaveLength(0);
  });

  test('a job never overlaps itself; stop waits for the run in progress and schedules nothing after', async () => {
    const timers = fakeTimers();
    let release;
    const job = {
      name: 'slow',
      intervalMs: 10,
      run: jest.fn(() => new Promise((r) => (release = () => r({})))),
    };
    const runner = createRunner({ jobs: [job], logger: { info() {}, error() {} }, timers });
    runner.start();
    runner.start(); // second tick while the first runs: ignored
    await settle();
    expect(job.run).toHaveBeenCalledTimes(1);
    expect(runner.running()).toEqual(['slow']);
    const stopped = runner.stop();
    release();
    await stopped;
    expect(timers.pending).toHaveLength(0);
    runner.start();
    await settle();
    expect(job.run).toHaveBeenCalledTimes(1);
  });
});
