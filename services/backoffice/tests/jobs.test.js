'use strict';
// The back-office jobs (A73): what each statement guards, and how the house-seat job goes from show to show.
const mockQuery = jest.fn();
jest.mock('@cbp/db', () => ({
  QueryTypes: { SELECT: 'SELECT' },
  withSystemContext: jest.fn((reason, fn) => fn()),
  withTransaction: jest.fn((ctx, fn) => fn()),
  withDeadlockRetry: jest.fn((fn) => fn()),
  isDbUnavailable: (err) => err.message === 'no connection',
  getSequelize: () => ({ query: mockQuery }),
}));
jest.mock('@cbp/common/audit', () => ({ audit: jest.fn() }));
jest.mock('../src/services/screenLock', () => ({ lockScreen: jest.fn() }));
jest.mock('../src/services/showSeats', () => ({ recalculateBlocks: jest.fn(async () => [{}, {}]) }));

const { withTransaction, withSystemContext } = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { ServiceBusyError } = require('@cbp/common/errors');
const { lockScreen } = require('../src/services/screenLock');
const { recalculateBlocks } = require('../src/services/showSeats');
const { backofficeJobs } = require('../src/jobs');
const { CLOSE_SHOWS, PURGE_SHOW_SEATS } = require('../src/jobs/shows');
const { releaseHouseSeats, DUE_SHOWS_SQL, JOB_LOCK_SQL, STAMP_SQL } = require('../src/jobs/houseSeats');

const AT = new Date('2027-01-10T10:00:00Z');
const show = (id, screenId = 1, tenantId = 7) => ({ id, tenantId, screenId });
let db;
beforeEach(() => {
  jest.clearAllMocks();
  lockScreen.mockReset();
  db = { due: [], lock: 0, gone: [], stampLost: [] };
  mockQuery.mockImplementation(async (sql, { replacements: r }) => {
    if (sql === JOB_LOCK_SQL) return [{ locked: db.lock }];
    if (sql === STAMP_SQL) return db.stampLost.includes(r.showId) ? [] : [{ releasedAt: AT }];
    if (sql === DUE_SHOWS_SQL)
      return db.due.filter((s) => r.showId === null || (s.id === r.showId && !db.gone.includes(s.id)));
    return [{ locked: 0, closed: 3, deleted: 5 }];
  });
});

test('the jobs, their intervals and their batches', async () => {
  const jobs = backofficeJobs();
  expect(jobs.map((j) => [j.name, j.intervalMs / 60000])).toEqual([
    ['closeShows', 5],
    ['releaseHouseSeats', 1],
    ['purgeShowSeats', 60],
  ]);
  expect(await jobs[0].run()).toEqual({ closed: 3, batches: 1, skipped: false });
  expect(await jobs[1].run()).toEqual({ released: 0, busy: 0, skipped: false });
  expect(await jobs[2].run()).toEqual({ deleted: 5, batches: 1, skipped: false });
  expect(withSystemContext.mock.calls.map((c) => c[0])).toEqual([
    'job:closeShows',
    'job:releaseHouseSeats',
    'job:purgeShowSeats',
  ]);
});

test('every statement takes its lock without waiting, and changes a bounded number of rows', () => {
  for (const sql of [CLOSE_SHOWS.sql, PURGE_SHOW_SEATS.sql, JOB_LOCK_SQL])
    expect(sql).toMatch(/sp_getapplock[^;]*@LockOwner = 'Transaction', @LockTimeout = 0;/);
  expect(CLOSE_SHOWS.sql).toMatch(
    /UPDATE TOP \(:batch\)[^;]*WHERE sh\.Status = 'OPEN' AND sh\.StartsAtUtc <=/,
  );
  expect(PURGE_SHOW_SEATS.sql).toMatch(/DELETE TOP \(:batch\)[^;]*ss\.TenantId = o\.TenantId/);
  expect(DUE_SHOWS_SQL).toContain('r.TenantId = sh.TenantId');
});

describe('releaseHouseSeats', () => {
  test('each show in its own company’s transaction: lock, look again, stamp, recalculate, audit', async () => {
    db.due = [show(1), show(2, 5, 8)];
    expect(await releaseHouseSeats()).toEqual({ released: 2, busy: 0, skipped: false });
    expect(withTransaction.mock.calls.map((c) => c[0])).toEqual([{ tenantId: 7 }, { tenantId: 8 }]);
    expect(lockScreen).toHaveBeenLastCalledWith({ tenantId: 8 }, 5);
    expect(recalculateBlocks).toHaveBeenLastCalledWith({ tenantId: 8 }, 5, { showId: 2 });
    expect(audit).toHaveBeenLastCalledWith(
      { tenantId: 8 },
      {
        action: 'HOUSE_SEATS_RELEASED',
        entity: 'Show',
        entityId: 2,
        after: { houseSeatsReleasedAtUtc: AT, seatsChanged: 2 },
      },
    );
    expect(mockQuery.mock.calls.map((c) => c[0])).toEqual([
      DUE_SHOWS_SQL,
      ...[1, 2].flatMap(() => [JOB_LOCK_SQL, DUE_SHOWS_SQL, STAMP_SQL]),
    ]);
  });

  test('a show no longer due, or changed by somebody else before the stamp, is left alone', async () => {
    db.due = [show(1), show(2)];
    db.gone = [1];
    db.stampLost = [2];
    expect(await releaseHouseSeats()).toEqual({ released: 0, busy: 0, skipped: false });
    expect(recalculateBlocks).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  test('a busy screen is asked once and its shows wait for the next run; the others go on', async () => {
    db.due = [show(1), show(2), show(3, 9)];
    lockScreen.mockRejectedValueOnce(new ServiceBusyError());
    expect(await releaseHouseSeats()).toEqual({ released: 1, busy: 2, skipped: false });
    expect(lockScreen).toHaveBeenCalledTimes(2);
  });

  test('another instance running the job ends this run', async () => {
    db.due = [show(1), show(2)];
    db.lock = -1;
    expect(await releaseHouseSeats()).toEqual({ released: 0, busy: 0, skipped: true });
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(lockScreen).not.toHaveBeenCalled();
  });

  test('one failing show doesn’t stop the others, and the run is reported as failed', async () => {
    db.due = [show(1), show(2, 9)];
    lockScreen.mockRejectedValueOnce(new Error('odd'));
    await expect(releaseHouseSeats()).rejects.toThrow('1 failed, 1 released; first: odd');
  });

  test('no database: stop at once', async () => {
    db.due = [show(1), show(2)];
    lockScreen.mockRejectedValue(new Error('no connection'));
    await expect(releaseHouseSeats()).rejects.toThrow('no connection');
    expect(lockScreen).toHaveBeenCalledTimes(1);
  });
});
