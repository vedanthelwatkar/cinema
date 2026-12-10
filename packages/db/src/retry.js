'use strict';
// A34 (docs/booking-engine.md → Deadlocks): SQL Server picks a deadlock victim (error 1205) and
// rolls its transaction back. The whole transaction is then safe to run again. Wrap the OUTERMOST
// unit of work:
//
//   withDeadlockRetry(() => withTransaction(ctx, async () => { ... }))
//
// Never inside a transaction: a nested retry would re-run half a transaction that the server has
// already rolled back. The wait (with jitter) happens after the failed attempt has rolled back and
// released its connection, so a retry never holds locks while it sleeps.
const { currentTransaction } = require('./context');

const DEADLOCK = 1205;

/** True for SQL Server's deadlock-victim error, however Sequelize/tedious wrapped it. */
function isDeadlock(err) {
  for (let e = err, depth = 0; e && depth < 5; e = e.parent || e.original || e.cause, depth += 1) {
    if (e.number === DEADLOCK) return true;
  }
  return false;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @template T
 * @param {() => Promise<T>} fn the whole unit of work, opening its own transaction
 * @param {{ maxAttempts?: number, baseDelayMs?: number, random?: () => number, wait?: (ms: number) => Promise<void> }} [opts]
 * @returns {Promise<T>}
 */
async function withDeadlockRetry(fn, opts = {}) {
  const { maxAttempts = 3, baseDelayMs = 25, random = Math.random, wait = sleep } = opts;
  if (currentTransaction())
    throw new Error('withDeadlockRetry must wrap the outermost transaction, not run inside one');
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!isDeadlock(err) || attempt >= maxAttempts) throw err;
      // Exponential backoff with full jitter: 0..base, 0..2*base, ...
      await wait(Math.floor(random() * baseDelayMs * 2 ** (attempt - 1)));
    }
  }
}

module.exports = { withDeadlockRetry, isDeadlock };
