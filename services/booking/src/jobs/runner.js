'use strict';
// Runs each job on its interval (A73: the worker entry point only boots this). A job never
// overlaps itself in one process; across instances its own application lock decides. A failed
// run is logged and retried at the next tick; it never stops the other jobs.
/**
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
    const p = Promise.resolve()
      .then(() => job.run())
      .then(
        (result) => logger.info('job done', { job: job.name, ms: Date.now() - started, ...result }),
        (err) => logger.error('job failed', { job: job.name, err }),
      )
      .finally(() => {
        running.delete(job.name);
        schedule(job);
      });
    running.set(job.name, p);
    await p;
  }

  function schedule(job) {
    if (stopped) return;
    handles.set(
      job.name,
      timers.setTimeout(() => tick(job), job.intervalMs),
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

module.exports = { createRunner };
