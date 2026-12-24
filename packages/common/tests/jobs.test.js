'use strict';
// The runner and the batch loop every background worker shares (A73).
const mockQuery = jest.fn();
jest.mock('@cbp/db', () => ({
  QueryTypes: { SELECT: 'SELECT' },
  withSystemContext: jest.fn((reason, fn) => fn()),
  withDeadlockRetry: jest.fn((fn) => fn()),
  getSequelize: () => ({ query: mockQuery }),
}));

const { withSystemContext } = require('@cbp/db');
const { createRunner, runBatches, RETRY_MS } = require('../src/jobs');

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

  test('a failed daily job is tried again after five minutes, not the next day', async () => {
    const timers = fakeTimers();
    const day = 24 * 60 * 60 * 1000;
    const run = jest.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue({});
    const runner = createRunner({
      jobs: [{ name: 'daily', intervalMs: day, run }],
      logger: { info() {}, error() {} },
      timers,
    });
    runner.start();
    await settle();
    expect(timers.pending[0].ms).toBe(RETRY_MS);
    timers.pending.shift().fn();
    await settle();
    expect(timers.pending[0].ms).toBe(day);
    await runner.stop();
  });
});

describe('runBatches', () => {
  const def = { name: 'close', sql: 'STATIC', counts: 'closed' };
  const answers = (...rows) => rows.forEach((r) => mockQuery.mockResolvedValueOnce([r]));
  beforeEach(() => jest.clearAllMocks());

  test('batches until a short one, each its own system transaction with its reason', async () => {
    answers({ locked: 0, closed: 2 }, { locked: 0, closed: 1 });
    expect(await runBatches(def, { batchSize: 2, maxBatches: 9 })).toEqual({
      closed: 3,
      batches: 2,
      skipped: false,
    });
    expect(withSystemContext.mock.calls.map((c) => c[0])).toEqual(['job:close', 'job:close']);
    expect(mockQuery).toHaveBeenCalledWith('STATIC', { replacements: { batch: 2 }, type: 'SELECT' });
  });

  test('stops when another instance has the lock, and at maxBatches', async () => {
    answers({ locked: 0, closed: 2 }, { locked: -1, closed: 0 });
    expect(await runBatches(def, { batchSize: 2, maxBatches: 9 })).toEqual({
      closed: 2,
      batches: 1,
      skipped: true,
    });
    answers({ locked: 0, closed: 2 });
    expect(await runBatches(def, { batchSize: 2, maxBatches: 1 })).toEqual({
      closed: 2,
      batches: 1,
      skipped: false,
    });
  });
});
