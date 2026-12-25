'use strict';
// A42 / A5.4: bcrypt at cost 12 is ~250–400 ms of CPU. Run on the main thread it stalls every
// other request in the process, so hashes and compares run on a small worker-thread pool. The
// queue is bounded: past it a login gets 503 SERVICE_BUSY rather than waiting behind a burst.
// The stored format stays bcrypt (bcryptjs in the workers): no rehash migration.
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { ServiceBusyError } = require('../errors');

const WORKER = path.join(__dirname, 'hashWorker.js');
const settings = { threads: 2, maxQueue: 64 };
const workers = [];
const idle = [];
const queue = [];
const inFlight = new Map(); // worker → job
let nextId = 1;

/** Pool size and queue bound; call before the first hash (tests and boot). */
function configureHashPool({ threads, maxQueue } = {}) {
  if (threads) settings.threads = threads;
  if (maxQueue) settings.maxQueue = maxQueue;
}

function spawn() {
  const w = new Worker(WORKER);
  w.on('message', ({ id, result, error }) => {
    if (!workers.includes(w)) return; // stopped meanwhile: closeHashPool has answered its job
    const job = inFlight.get(w);
    inFlight.delete(w);
    if (job && job.id === id) {
      if (error) job.reject(new Error(error));
      else job.resolve(result);
    }
    idle.push(w);
    w.unref(); // only a running job keeps the process alive: a finished script must exit
    pump();
  });
  // An error is followed by an exit, and closeHashPool ends workers too: only the first counts.
  const fail = (err) => {
    if (!workers.includes(w)) return;
    const job = inFlight.get(w);
    inFlight.delete(w);
    workers.splice(workers.indexOf(w), 1);
    const i = idle.indexOf(w);
    if (i >= 0) idle.splice(i, 1);
    if (job) job.reject(err instanceof Error ? err : new Error(`hash worker exited (${err})`));
    pump();
  };
  w.on('error', fail);
  w.on('exit', fail);
  workers.push(w);
  idle.push(w);
}

function pump() {
  while (queue.length) {
    if (!idle.length && workers.length < settings.threads) spawn();
    const w = idle.pop();
    if (!w) return;
    const job = queue.shift();
    inFlight.set(w, job);
    w.ref();
    w.postMessage({ id: job.id, op: job.op, password: job.password, hashOrCost: job.hashOrCost });
  }
}

function run(op, password, hashOrCost) {
  if (queue.length >= settings.maxQueue)
    return Promise.reject(
      new ServiceBusyError('Too many sign-ins at once. Try again shortly.', { reason: 'HASH_QUEUE' }),
    );
  return new Promise((resolve, reject) => {
    queue.push({ id: nextId++, op, password, hashOrCost, resolve, reject });
    pump();
  });
}

/** Stop every worker (tests, graceful shutdown). Jobs that wait or run are refused: nobody may wait for ever. */
async function closeHashPool() {
  const all = workers.splice(0);
  idle.length = 0;
  const jobs = [...inFlight.values(), ...queue.splice(0)];
  inFlight.clear();
  for (const job of jobs) job.reject(new ServiceBusyError('The service is stopping. Try again shortly.'));
  for (const w of all) await w.terminate();
}

module.exports = {
  configureHashPool,
  closeHashPool,
  hashOnPool: (password, cost) => run('hash', password, cost),
  compareOnPool: (password, hash) => run('compare', password, hash),
  poolStats: () => ({ workers: workers.length, queued: queue.length, busy: inFlight.size }),
};
