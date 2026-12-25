'use strict';
// What background jobs share (docs/architecture.md → Background jobs): the runner, and the loop of small batches.
// The jobs themselves live in each service's src/jobs; bootService runs them inside the service (D127).
// tenancy-check: allow imported for runBatches only, which the services' jobs call
const { withSystemContext, withDeadlockRetry, getSequelize, QueryTypes } = require('@cbp/db');

// A failed run is tried again after this long at most: a daily job doesn't wait for the next day.
const RETRY_MS = 5 * 60 * 1000;

/**
 * Runs each job on its interval. A job never overlaps itself in one process; across instances its own
 * application lock decides. A failed run is logged and tried again; it never stops the other jobs.
 * @param {{ jobs: { name: string, intervalMs: number, run: () => Promise<object> }[], logger: object,
 *           timers?: { setTimeout: Function, clearTimeout: Function } }} opts
 */
function createRunner({ jobs, logger, timers = { setTimeout, clearTimeout } }) {
  const handles = new Map();
  const running = new Map();
  let stopped = false;

  async function tick(job) {
    if (stopped || running.has(job.name)) return;
    const started = Date.now();
    let next = job.intervalMs;
    const p = Promise.resolve()
      .then(() => job.run())
      .then(
        (result) => logger.info('job done', { job: job.name, ms: Date.now() - started, ...result }),
        (err) => {
          next = Math.min(job.intervalMs, RETRY_MS);
          logger.error('job failed', { job: job.name, err });
        },
      )
      .finally(() => {
        running.delete(job.name);
        schedule(job, next);
      });
    running.set(job.name, p);
    await p;
  }

  function schedule(job, ms) {
    if (stopped) return;
    handles.set(
      job.name,
      timers.setTimeout(() => tick(job), ms),
    );
  }

  return {
    /** Runs every job once now, then on its interval. */
    start() {
      for (const job of jobs) tick(job);
    },
    /** No new runs; waits for the ones in progress. */
    async stop() {
      stopped = true;
      for (const h of handles.values()) timers.clearTimeout(h);
      await Promise.allSettled([...running.values()]);
    },
    running: () => [...running.keys()],
  };
}

/**
 * Runs one static statement in batches, each its own short transaction for every tenant, until a batch comes
 * back short, another instance holds the job's lock, or maxBatches. The statement takes the lock itself
 * (LockTimeout 0) and answers one row: `locked`, and the number of rows it changed under the name `counts`.
 * `$batch` and `values` are bound, so the text and its plan stay the same. A batch that loses a deadlock runs again.
 * @param {{ name: string, sql: string, counts?: string, values?: object }} def
 * @param {{ batchSize: number, maxBatches: number }} opts
 * @returns {Promise<{ batches: number, skipped: boolean }>} with the total under the name `counts`
 */
async function runBatches({ name, sql, counts = 'deleted', values = {} }, { batchSize, maxBatches }) {
  let total = 0;
  let batches = 0;
  const done = (skipped) => ({ [counts]: total, batches, skipped });
  while (batches < maxBatches) {
    const [row] = await withDeadlockRetry(() =>
      // tenancy-check: allow a background job over every company's rows; never reached from a request
      withSystemContext(`job:${name}`, () =>
        getSequelize().query(sql, {
          bind: { ...values, batch: batchSize },
          type: QueryTypes.SELECT,
        }),
      ),
    );
    if (row.locked < 0) return done(true);
    batches += 1;
    total += row[counts];
    if (row[counts] < batchSize) break;
  }
  return done(false);
}

module.exports = { createRunner, runBatches, RETRY_MS };
